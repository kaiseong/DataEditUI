import { NextResponse } from "next/server";

// Hands the Hugging Face OAuth app's ID and scopes from the web container's
// environment (docs/configuration.md) to the browser, which signs in with
// them. Both are public.

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET() {
  const clientId = process.env.OAUTH_CLIENT_ID;
  const scopes = process.env.OAUTH_SCOPES;
  if (!clientId) {
    return NextResponse.json({ enabled: false });
  }
  return NextResponse.json({
    enabled: true,
    clientId,
    scopes: scopes ?? "openid profile",
  });
}
