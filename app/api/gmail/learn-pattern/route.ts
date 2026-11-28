export const dynamic = "force-dynamic";
import { NextRequest, NextResponse } from "next/server";
import { getAdminDb } from "@/lib/firebase/admin";
import { learnPartnerEmailSearchPattern } from "@/functions/src/partners/emailLearning";
import { getServerUserIdWithFallback, unauthorizedResponse } from "@/lib/auth/get-server-user";

const db = getAdminDb();
const INTEGRATIONS_COLLECTION = "emailIntegrations";

/**
 * POST /api/gmail/learn-pattern
 * Learn an email search pattern for a partner
 *
 * Body: {
 *   partnerId: string;
 *   pattern: string;
 *   integrationId: string;
 *   transactionId?: string;
 * }
 */
export async function POST(request: NextRequest) {
  try {
    const userId = await getServerUserIdWithFallback(request);
    const body = await request.json();
    const { partnerId, pattern, integrationId, transactionId } = body;

    if (!partnerId || !pattern || !integrationId) {
      return NextResponse.json(
        { error: "Missing required fields: partnerId, pattern, integrationId" },
        { status: 400 }
      );
    }

    // Skip empty or very short patterns
    if (pattern.trim().length < 2) {
      return NextResponse.json({
        success: true,
        skipped: true,
        reason: "Pattern too short",
      });
    }

    // Verify the integration belongs to the user
    const integrationSnap = await db
      .collection(INTEGRATIONS_COLLECTION)
      .doc(integrationId)
      .get();

    if (!integrationSnap.exists) {
      return NextResponse.json(
        { error: "Integration not found or unauthorized" },
        { status: 404 }
      );
    }

    const integration = integrationSnap.data()!;
    if (integration.userId !== userId) {
      return NextResponse.json(
        { error: "Integration not found or unauthorized" },
        { status: 404 }
      );
    }

    // Add the pattern to the Partner, through Partner email learning (#631).
    const outcome = await learnPartnerEmailSearchPattern(db, userId, partnerId, {
      pattern: pattern.trim(),
      integrationIds: [integrationId],
      confidence: 60,
      sourceTransactionId: transactionId,
    });
    if (outcome === "not-found") throw new Error("Partner not found");

    return NextResponse.json({
      success: true,
      message: "Pattern learned successfully",
    });
  } catch (error) {
    const unauthorized = unauthorizedResponse(error);
    if (unauthorized) return unauthorized;
    console.error("Error learning email pattern:", error);

    // Don't fail the request for pattern learning issues
    // This is a non-critical operation
    return NextResponse.json({
      success: false,
      error: error instanceof Error ? error.message : "Failed to learn pattern",
    });
  }
}
