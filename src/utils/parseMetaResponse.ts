
import { Response } from 'node-fetch';

export async function handleMetaResponse(res: Response) {
  const body = await res.text();
  let data: any;
  try {
    data = JSON.parse(body);
  } catch {
    data = {
      nonJsonResponse: true,
      rawResponse: body
    };
  }
  if (!res.ok) {
    const metaMessage =
      data?.error?.error_user_msg ||
      data?.error?.error_user_title ||
      data?.error?.message;
  
    throw new Error(
      metaMessage || JSON.stringify(data)
    );
  }
  return data; 
}
