export const dynamic = "force-dynamic";
import { NextRequest, NextResponse } from "next/server";
import { getServerUserIdWithFallback, unauthorizedResponse } from "@/lib/auth/get-server-user";

/**
 * The browser extension's debug log is switched off (#635).
 *
 * The extension still posts here, so the route stays and answers, but it
 * stores nothing and reads nothing. On self-host it never stored anything:
 * its table was in no data policy, so every request answered 500. Storing
 * again needs, first: caps on the body and on each field (it carries page
 * HTML, bank portals included), a rate and row limit per User, retention, and
 * coverage by account deletion and the data export.
 *
 * No client SDK and no Admin SDK here: the server-route guard
 * (functions/src/selfhost/browser-writes.test.ts) allows no route a write.
 */

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type",
};

export async function OPTIONS() {
  return new Response(null, {
    status: 204,
    headers: corsHeaders,
  });
}

/**
 * POST /api/browser/log
 * Takes the extension's debug data from a signed-in caller and discards it.
 */
export async function POST(request: NextRequest) {
  try {
    await getServerUserIdWithFallback(request);
    return new Response(null, { status: 204, headers: corsHeaders });
  } catch (error) {
    const unauthorized = unauthorizedResponse(error);
    if (unauthorized) return unauthorized;
    console.error("Browser debug log failed:", error);
    return NextResponse.json({ error: "Log failed" }, { status: 500, headers: corsHeaders });
  }
}

/**
 * GET /api/browser/log
 * Nothing is stored, so a signed-in caller gets an empty list.
 */
export async function GET(request: NextRequest) {
  try {
    await getServerUserIdWithFallback(request);
    return NextResponse.json({ ok: true, logs: [], count: 0 }, { headers: corsHeaders });
  } catch (error) {
    const unauthorized = unauthorizedResponse(error);
    if (unauthorized) return unauthorized;
    console.error("Browser debug log GET failed:", error);
    return NextResponse.json({ error: "Fetch failed" }, { status: 500, headers: corsHeaders });
  }
}
