import { NextResponse } from "next/server";
import { WEB_BUILD } from "@/lib/system-status";

export const dynamic = "force-dynamic";

// The build this web server runs. An open tab compares it with the build it
// loaded and asks for a reload once an update has replaced it.
export function GET() {
  return NextResponse.json(
    { build: WEB_BUILD },
    { headers: { "Cache-Control": "no-store" } },
  );
}
