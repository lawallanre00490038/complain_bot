import { Queue, QueueEvents, Worker } from 'bullmq';
import { Redis } from 'ioredis';
import type { SendWhatsAppMessageOrTemplateParams } from '../whatsapp-client.js';

type SurveyWorkflowInput = {
  to: string;
  surveyId: string;
  topic: string;
  mode?: 'ai' | 'manual';
  context?: string;
  surveyIntroTemplateId?: string;
};

export type WhatsAppSendTask =
  | { type: 'message-or-template'; payload: SendWhatsAppMessageOrTemplateParams }
  | {
      type: 'flow';
      payload: {
        to: string;
        flowId: string;
        flowToken: string;
        cta: string;
        headerText?: string;
        bodyText?: string;
        footerText?: string;
        flowMode?: 'draft' | 'published';
        phoneNumberId?: string;
      };
    }
  | { type: 'survey-workflow'; inputData: SurveyWorkflowInput };

export type WhatsAppSendOutcome =
  | { status: 'completed'; value: unknown }
  | { status: 'failed'; error: string };

const redisUrl = process.env.REDIS_URL;
if (!redisUrl) {
  throw new Error('REDIS_URL is required to process WhatsApp send jobs');
}

const connection = new Redis(redisUrl, {
  maxRetriesPerRequest: null,
  tls: redisUrl.startsWith('rediss://') ? {} : undefined,
});
connection.on('error', (error: Error) => {
  console.error('[WhatsApp Queue] Redis connection error:', error.message);
});

const positiveInteger = (name: string, fallback: number): number => {
  const value = Number(process.env[name] || fallback);
  if (!Number.isSafeInteger(value) || value < 1) {
    throw new Error(`${name} must be a positive integer`);
  }
  return value;
};

const concurrency = positiveInteger('BULLMQ_CONCURRENCY', 5);
const limiterMax = positiveInteger('BULLMQ_LIMITER_MAX', 20);
const limiterDuration = positiveInteger('BULLMQ_LIMITER_DURATION_MS', 1000);
const lockDuration = positiveInteger('BULLMQ_LOCK_DURATION_MS', 120000);
const completedAgeHours = positiveInteger('BULLMQ_REMOVE_ON_COMPLETE_AGE_HOURS', 1);
const completedCount = positiveInteger('BULLMQ_REMOVE_ON_COMPLETE_COUNT', 1000);
const failedAgeDays = positiveInteger('BULLMQ_REMOVE_ON_FAIL_AGE_DAYS', 1);

const queueName = 'firstbank-mail-senegal-whatsapp-send';

export const whatsappSendQueue = new Queue<WhatsAppSendTask>(queueName, {
  connection,
  defaultJobOptions: {
    // Outbound sends are not idempotent, so automatic retries could duplicate messages.
    attempts: 1,
    removeOnComplete: { age: completedAgeHours * 3600, count: completedCount },
    removeOnFail: { age: failedAgeDays * 24 * 3600 },
  },
});

const whatsappSendQueueEvents = new QueueEvents(queueName, { connection });

new Worker<WhatsAppSendTask>(
  queueName,
  async (job) => {
    switch (job.data.type) {
      case 'message-or-template': {
        const { sendWhatsAppMessageOrTemplate } = await import('../whatsapp-client.js');
        return sendWhatsAppMessageOrTemplate(job.data.payload);
      }
      case 'flow': {
        const { sendFlowMessage } = await import('../mastra/metaFlowApi.js');
        return sendFlowMessage(job.data.payload);
      }
      case 'survey-workflow': {
        const { mastra } = await import('../mastra/index.js');
        const workflow = mastra.getWorkflow('surveyWorkflow');
        const run = await workflow.createRun();
        return run.start({ inputData: job.data.inputData });
      }
    }
  },
  {
    connection,
    concurrency,
    lockDuration,
    limiter: { max: limiterMax, duration: limiterDuration },
  },
).on('failed', (job, error) => {
  console.error(`[WhatsApp Queue] Job ${job?.id} failed:`, error.message);
});

whatsappSendQueueEvents.on('error', (error: Error) => {
  console.error('[WhatsApp Queue] Queue events error:', error.message);
});

export async function enqueueWhatsAppBatch(
  tasks: WhatsAppSendTask[],
): Promise<WhatsAppSendOutcome[]> {
  if (tasks.length === 0) return [];

  const jobs = await whatsappSendQueue.addBulk(
    tasks.map((task) => ({ name: task.type, data: task })),
  );

  return Promise.all(
    jobs.map(async (job): Promise<WhatsAppSendOutcome> => {
      try {
        return {
          status: 'completed',
          value: await job.waitUntilFinished(whatsappSendQueueEvents),
        };
      } catch (error) {
        return {
          status: 'failed',
          error: error instanceof Error ? error.message : String(error),
        };
      }
    }),
  );
}
