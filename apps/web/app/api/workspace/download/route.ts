import { NextRequest, NextResponse } from "next/server";
import { Readable } from "stream";
import { getProvider } from "@/lib/workspace";
import {
  getBaseKitPath,
  mergeWorkspaceIntoBaseKit,
} from "@/lib/workspace/merge-download-kit";

/** Archiving + downloading from the Daytona sandbox can be slow; allow up to 5 min. */
export const maxDuration = 300;

type DownloadBody = {
  workspaceId?: string;
  /**
   * Must be true: the response is the .tar.gz bytes with Content-Disposition.
   * (The old `stream: false` JSON `{ downloadUrl }` mode relied on E2B signed URLs;
   * Daytona has no equivalent, so it is no longer supported.)
   */
  stream?: boolean;
  /**
   * When true (default), merge the sandbox `workspace/` into prebuilt `mcp-apps-starter` if
   * `.download-kit/base.tar.gz` exists (from `prebuild`). Set false for MCP-only tarball.
   */
  fullKit?: boolean;
};

export async function POST(req: NextRequest) {
  try {
    const body = (await req.json()) as DownloadBody;
    const { workspaceId, stream, fullKit = true } = body;
    if (!workspaceId) {
      return NextResponse.json(
        { error: "workspaceId is required" },
        { status: 400 },
      );
    }

    if (!stream) {
      return NextResponse.json(
        { error: "Only stream: true is supported (no signed download URLs)" },
        { status: 400 },
      );
    }

    const provider = getProvider();
    const archive = await provider.downloadArchive(workspaceId);

    const safeId =
      workspaceId.replace(/[^\w-]/g, "").slice(0, 16) || "workspace";
    const basePath = getBaseKitPath();

    if (fullKit && basePath) {
      try {
        const nodeStream = await mergeWorkspaceIntoBaseKit(
          archive,
          basePath,
        );
        const webStream = Readable.toWeb(nodeStream);
        return new NextResponse(webStream as unknown as BodyInit, {
          status: 200,
          headers: {
            "Content-Type": "application/gzip",
            "Content-Disposition": `attachment; filename="mcp-app-kit-${safeId}.tar.gz"`,
          },
        });
      } catch (mergeErr) {
        const msg =
          mergeErr instanceof Error ? mergeErr.message : String(mergeErr);
        console.error(
          "[workspace/download] full-kit merge failed, falling back to MCP-only",
          msg,
        );
      }
    } else if (fullKit && !basePath) {
      console.warn(
        "[workspace/download] fullKit requested but .download-kit/base.tar.gz missing — MCP-only",
      );
    }

    return new NextResponse(new Uint8Array(archive), {
      status: 200,
      headers: {
        "Content-Type": "application/gzip",
        "Content-Disposition": `attachment; filename="workspace-${safeId}.tar.gz"`,
      },
    });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    console.error("[workspace/download]", message);
    return NextResponse.json({ error: message }, { status: 500 });
  }
}
