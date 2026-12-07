import { NextResponse } from "next/server";
import { getServerHardwareProfile } from "../../../../lib/system/serverHardwareProfiler";
import { sanitizeError } from "../../../../lib/security/errors";
import { problemJsonResponse } from "../../../../lib/agent/problemDetails";

export const dynamic = "force-dynamic";

export async function GET() {
  try {
    const profile = await getServerHardwareProfile();
    return NextResponse.json(
      {
        success: true,
        profile,
        timestamp: new Date().toISOString(),
      },
      {
        headers: {
          "Access-Control-Allow-Origin": "*",
          "Cross-Origin-Resource-Policy": "cross-origin",
        },
      }
    );
  } catch (error: unknown) {
    const safe = sanitizeError(error, "GET /api/system/hardware");
    return NextResponse.json(
      {
        success: false,
        error: safe.error,
        code: safe.code,
        title: safe.title,
        detail: safe.detail,
        resolution: safe.resolution,
        status: safe.status,
      },
      {
        status: safe.status,
        headers: {
          "Access-Control-Allow-Origin": "*",
          "Cross-Origin-Resource-Policy": "cross-origin",
        },
      }
    );
  }
}

function methodNotAllowed() {
  return problemJsonResponse(
    {
      status: 405,
      code: "method_not_allowed",
      title: "Method Not Allowed",
      detail: "Only GET, HEAD, and OPTIONS are supported on /api/system/hardware.",
      resolution: "Send a GET request to /api/system/hardware to inspect server encoder capabilities.",
      instance: "/api/system/hardware",
    },
    {
      Allow: "GET, HEAD, OPTIONS",
      "Access-Control-Allow-Origin": "*",
      "Cross-Origin-Resource-Policy": "cross-origin",
    }
  );
}

export const POST = methodNotAllowed;
export const PUT = methodNotAllowed;
export const PATCH = methodNotAllowed;
export const DELETE = methodNotAllowed;
