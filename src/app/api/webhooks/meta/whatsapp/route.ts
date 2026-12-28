import {
  handleMetaWebhookGet,
  handleMetaWebhookPost,
} from "@/lib/meta-webhook";

export const dynamic = "force-dynamic";

export async function GET(req: Request) {
  return handleMetaWebhookGet(req);
}

export async function POST(req: Request) {
  return handleMetaWebhookPost(req);
}
