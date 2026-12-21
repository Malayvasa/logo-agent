import type { LogoRequest } from "@/types";
import { fetchFavicon } from "./fetch-favicon";
import { vectorize, ImageFetchError } from "./vectorize";
import { normalizeSvg } from "./normalize-svg";
import { commitAndCreatePR, mergePR } from "./github";
import { executeLinearTool } from "./composio";
import { fetchWithLinearAuth } from "./linear-fetch";
import { labelIfWordmark } from "./wordmark-label";
import { findEmbeddedRaster, embeddedRasterMessage } from "./svg-raster";
import { claimRun } from "./run-claim";
import { looksLikeHtml, svgDocumentProblem } from "./image-check";
import {
  linearInReviewStateId,
  linearDoneStateId,
  repoOwner,
  repoName,
  repoBranch,
  UNKNOWN_WEBSITE,
} from "./config";

async function createComment(issueId: string, body: string): Promise<string | null> {
  try {
    const result = await executeLinearTool("LINEAR_CREATE_LINEAR_COMMENT", {
      issue_id: issueId,
      body,
    });
    return result.data?.comment?.id || result.data?.id || null;
  } catch (err) {
    console.error(`[process-logo] Failed to create comment:`, err);
    return null;
  }
}

async function updateComment(commentId: string, body: string): Promise<void> {
  try {
    await executeLinearTool("LINEAR_UPDATE_LINEAR_COMMENT", {
      comment_id: commentId,
      body,
    });
  } catch (err) {
    console.error(`[process-logo] Failed to update comment:`, err);
  }
}

async function deleteComments(ids: string[]): Promise<void> {
  await Promise.all(ids.map(async (id) => {
    try {
      await executeLinearTool("LINEAR_RUN_QUERY_OR_MUTATION", {
        query_or_mutation: `mutation DeleteComment($id: String!) { commentDelete(id: $id) { success } }`,
        variables: { id },
      });
      console.log(`[process-logo] Deleted old comment: ${id}`);
    } catch (err) {
      console.error(`[process-logo] Failed to delete comment ${id}:`, err);
    }
  }));
}

/**
 * Runs the pipeline for one request. Returns the PR URL, or "" when another
 * run already owns this request and this one stepped aside.
 */
export async function processLogo(request: LogoRequest): Promise<string> {
  const { slug, websiteUrl, issueIdentifier } = request;
  const trigger = request.trigger ?? { kind: "manual" };

  console.log(
    `[process-logo] Starting: slug=${slug}, url=${websiteUrl}, issue=${issueIdentifier}, trigger=${trigger.kind}`
  );

  // Post the status comment first: it doubles as this run's claim on the
  // request. The earliest claim wins and every duplicate delivery of the same
  // webhook steps aside here, before fetching, vectorizing or touching GitHub.
  const initialStatus = request.svgContent
    ? `**Logo Agent** processing **${slug}**\n\n✅ Using SVG you provided (${request.svgContent.length} chars)\n⏳ Creating PR...`
    : `**Logo Agent** processing **${slug}**\n\n⏳ Fetching favicon from ${websiteUrl}...`;
  const commentId = await createComment(request.issueId, initialStatus);

  if (commentId) {
    let claim: Awaited<ReturnType<typeof claimRun>> | null = null;
    try {
      claim = await claimRun(request.issueId, commentId, trigger);
    } catch (err) {
      // Can't read the issue back: carry on rather than drop the request.
      console.error(`[process-logo] Claim check failed for ${issueIdentifier}, running anyway:`, err);
    }
    if (claim && !claim.won) {
      console.log(
        `[process-logo] ${issueIdentifier} already has a run for this request (comment ${claim.winnerId}), stepping aside`
      );
      await deleteComments([commentId]);
      return "";
    }
    // Clear the previous run's result comments (never a later run's).
    if (claim?.won && claim.olderAgentCommentIds.length > 0) {
      await deleteComments(claim.olderAgentCommentIds);
    }
  } else {
    console.warn(`[process-logo] No status comment for ${issueIdentifier}; can't claim the run, running anyway`);
  }

  try {
    let rawSvg: string | null = null;
    let vectorizedWith = "";

    // Fast path: user pasted SVG markup in a Linear comment. Trust it as-is —
    // skip favicon discovery and the vectorizer, and go straight to normalize.
    // A paste that only wraps a raster falls back to the favicon path below
    // when the issue names a website (attached/linked SVGs do the same in the
    // candidate loop).
    if (request.svgContent) {
      console.log(`[process-logo] Using inline SVG from comment (${request.svgContent.length} chars)`);
      const pasteProblem = svgDocumentProblem(request.svgContent);
      if (pasteProblem) {
        throw new Error(`Provided content isn't usable SVG markup: ${pasteProblem}`);
      }
      const raster = findEmbeddedRaster(request.svgContent);
      if (!raster) {
        rawSvg = request.svgContent;
      } else if (websiteUrl && websiteUrl !== UNKNOWN_WEBSITE) {
        // The pasted SVG is a PNG/JPEG in an <image> wrapper, so it can't be
        // used, but the issue names a website: drop the paste and fetch the
        // logo from the site the normal way instead of failing the run.
        console.log(
          `[process-logo] Pasted SVG wraps a ${raster.format} (${raster.kind}), falling back to favicon from ${websiteUrl}`
        );
        if (commentId) {
          await updateComment(
            commentId,
            `**Logo Agent** processing **${slug}**\n\n⚠️ ${embeddedRasterMessage(raster)}\n⏳ Fetching favicon from ${websiteUrl} instead...`
          );
        }
      } else {
        throw new Error(embeddedRasterMessage(raster));
      }
    }

    if (!rawSvg) {
    // Step 1: Fetch favicon candidates
    let candidates: string[];
    if (request.imageUrl) {
      console.log(`[process-logo] Step 1: Using provided image URL: ${request.imageUrl}`);
      candidates = [request.imageUrl];
    } else {
      console.log(`[process-logo] Step 1: Fetching favicon from ${websiteUrl}`);
      const result = await fetchFavicon(websiteUrl);
      candidates = result.candidates;
    }
    console.log(`[process-logo] Got ${candidates.length} favicon candidates`);

    if (commentId) {
      await updateComment(commentId, `**Logo Agent** processing **${slug}**\n\n✅ Favicon candidates found (${candidates.length})\n⏳ Vectorizing image...`);
    }

    // Step 2: Try each candidate until one vectorizes successfully
    console.log(`[process-logo] Step 2: Vectorizing`);
    let lastError: Error | null = null;
    // Set when the SVG the designer attached or linked turns out to wrap a
    // raster; the favicon candidates get appended once, below.
    let providedSvgWrapsRaster = false;
    let fellBackToFavicon = false;

    // for...of visits candidates appended during the loop (the favicon fallback).
    for (const candidate of candidates) {
      try {
        console.log(`[process-logo] Trying candidate: ${candidate}`);

        // If the candidate is known/inferred to be an SVG, fetch it directly
        // and skip the vectorizer. Three signals:
        //   - pathname ends in .svg (handles ".svg?query=string" too)
        //   - explicit hint from the caller (Linear file-drop attachments
        //     don't have the extension on the URL — only in the alt text)
        let isSvgUrl = request.imageUrlIsSvg === true && candidate === request.imageUrl;
        if (!isSvgUrl) {
          try {
            isSvgUrl = new URL(candidate).pathname.toLowerCase().endsWith(".svg");
          } catch {
            isSvgUrl = candidate.toLowerCase().endsWith(".svg");
          }
        }
        if (isSvgUrl) {
          console.log(`[process-logo] Candidate is SVG, fetching directly (skipping vectorizer)`);
          const response = await fetchWithLinearAuth(candidate);
          if (!response.ok) {
            throw new ImageFetchError(`Failed to fetch SVG: ${response.status}`);
          }
          const svgContent = await response.text();
          // A site that redirects unknown paths to a landing page answers
          // 200 with HTML, and that HTML often has an inline <svg> icon in
          // it. That's how a web page was merged as trimble_connect.svg
          // (Dec 20) and jade_note_mcp.svg (Dec 14). Skip to the next
          // candidate.
          // (The content decides, not the header: a real SVG served as
          // text/html is still used.)
          const isSvgDocument = !svgDocumentProblem(svgContent);
          if (!isSvgDocument && looksLikeHtml(svgContent, response.headers.get("content-type"))) {
            throw new ImageFetchError(
              `Not an SVG: ${candidate} returned a web page (${response.headers.get("content-type") || "no content-type"})`
            );
          }
          if (isSvgDocument) {
            // A PNG wrapped in <image> isn't a vector. For a comment attachment
            // this falls back to the issue's website (or surfaces to the
            // designer if there is none); for a favicon candidate it moves on
            // to the next one.
            const raster = findEmbeddedRaster(svgContent);
            if (raster) {
              providedSvgWrapsRaster = candidate === request.imageUrl;
              throw new ImageFetchError(embeddedRasterMessage(raster));
            }
            rawSvg = svgContent;
            console.log(`[process-logo] Direct SVG fetched (${rawSvg.length} chars)`);
            break;
          } else {
            console.log(`[process-logo] URL ended in .svg but content is not valid SVG, falling back to vectorizer`);
          }
        }

        const result = await vectorize(candidate, { forceQuiver: request.forceQuiver });
        rawSvg = result.svgContent;
        vectorizedWith =
          result.quiverReason === "label"
            ? " (Quiver, requested by label)"
            : result.quiverReason === "gradient"
              ? " (Quiver, gradients detected)"
              : result.quiverReason === "fallback"
                ? " (Quiver, vectorizer.ai failed)"
                : "";
        console.log(`[process-logo] Vectorized SVG received via ${result.engine} (${rawSvg.length} chars)`);
        break;
      } catch (err) {
        lastError = err instanceof Error ? err : new Error(String(err));
        console.log(`[process-logo] Candidate failed: ${candidate} — ${lastError.message}`);
        // Only retry on image fetch/format errors, not on vectorizer API errors
        if (!(err instanceof ImageFetchError)) {
          throw lastError;
        }
        // An attached or linked SVG that only wraps a raster can't be used,
        // but if the issue names a website, fetch the logo from it instead of
        // failing the run (same as a pasted SVG, see the fast path above).
        if (
          providedSvgWrapsRaster &&
          !fellBackToFavicon &&
          websiteUrl &&
          websiteUrl !== UNKNOWN_WEBSITE
        ) {
          fellBackToFavicon = true;
          console.log(`[process-logo] Provided SVG wraps a raster, falling back to favicon from ${websiteUrl}`);
          if (commentId) {
            await updateComment(
              commentId,
              `**Logo Agent** processing **${slug}**\n\n⚠️ ${lastError.message}\n⏳ Fetching favicon from ${websiteUrl} instead...`
            );
          }
          const fallback = await fetchFavicon(websiteUrl);
          candidates.push(...fallback.candidates);
        }
      }
    }

    if (!rawSvg) {
      throw lastError || new Error("No favicon candidates available");
    }

    if (commentId) {
      await updateComment(commentId, `**Logo Agent** processing **${slug}**\n\n✅ Favicon fetched\n✅ Vectorized to SVG${vectorizedWith}\n⏳ Creating PR...`);
    }
    } // end favicon-discovery branch

    // Step 3: Normalize SVG to 128x128
    console.log(`[process-logo] Step 3: Normalizing SVG`);
    const normalizedSvg = normalizeSvg(rawSvg);

    // Step 4: Commit and create PR — always a fresh branch, so a re-run
    // triggered by a follow-up comment opens its own PR rather than amending
    // the previous one.
    console.log(`[process-logo] Step 4: Creating PR on GitHub`);
    const { prUrl, prNumber, branchName } = await commitAndCreatePR(
      slug,
      normalizedSvg,
      issueIdentifier
    );

    if (commentId) {
      await updateComment(commentId, `**Logo Agent** processing **${slug}**\n\n✅ Vectorized to SVG${vectorizedWith}\n✅ PR opened: ${prUrl}\n⏳ Merging...`);
    }

    // Step 5: Auto-merge. The PR isn't a review gate anymore — corrections
    // come in as follow-up comments, each of which opens (and merges) a new PR.
    console.log(`[process-logo] Step 5: Merging PR #${prNumber}`);
    let mergeCommitSha = "";
    let mergeError: string | null = null;
    try {
      mergeCommitSha = await mergePR(prNumber, branchName);
    } catch (err) {
      mergeError = err instanceof Error ? err.message : String(err);
      console.error(`[process-logo] Auto-merge failed for ${slug}:`, err);
    }

    // Step 6: Check the logo that landed for a wordmark and label the issue.
    // Best-effort: the logo is already live, so a classifier or Linear failure
    // only costs the label.
    let wordmarkNote = "";
    if (!mergeError) {
      try {
        const wordmark = await labelIfWordmark(request.issueId, slug, normalizedSvg);
        if (wordmark.flagged) {
          const text = wordmark.textSeen ? ` ("${wordmark.textSeen}")` : "";
          wordmarkNote = `\n\n⚠️ Looks like it contains a wordmark${text}, so it may be unreadable as a square icon. Labelled **Wordmark**; comment the bare symbol to replace it.`;
        }
      } catch (err) {
        console.error(`[process-logo] Wordmark check failed for ${slug}:`, err);
      }
    }

    // Step 7: Comment the result. Post-merge the branch is gone, so pin the
    // preview to the merge commit (falls back to the base branch when GitHub
    // didn't hand back a SHA).
    console.log(`[process-logo] Step 7: Updating Linear issue`);
    const previewRef = mergeCommitSha || repoBranch();
    const cacheBust = mergeCommitSha ? "" : `?v=${Date.now()}`;
    const svgPreviewUrl = `https://raw.githubusercontent.com/${repoOwner()}/${repoName()}/${previewRef}/src/assets/${slug}.svg${cacheBust}`;

    if (commentId) {
      await updateComment(
        commentId,
        mergeError
          ? `**Logo Agent** — PR open, merge failed ❌\n\n**PR:** ${prUrl}\n\n**Error:** ${mergeError}\n\nMerge the PR manually, or comment a replacement image here to open a new one.`
          : `**Logo Agent** — merged ✅\n\n**PR:** ${prUrl}\n\n![${slug} logo](${svgPreviewUrl})\n\nThe \`${slug}\` logo is live in the CDN. Not right? Comment a replacement image on this issue and the agent will open a new PR.${wordmarkNote}`
      );
    }

    // Step 8: Move the issue on once the logo has landed: Done if a Done
    // state is configured, otherwise In Review. A failed merge leaves the
    // issue where it is (Todo/Triage), so the board doesn't show a logo that
    // never landed as handled; the status comment carries the error and PR.
    // Kept inside its own try: a missing state ID must not fail the run.
    if (!mergeError) {
      try {
        const doneStateId = linearDoneStateId();
        await executeLinearTool("LINEAR_UPDATE_ISSUE", {
          issueId: request.issueId,
          stateId: doneStateId || linearInReviewStateId(),
        });
        console.log(`[process-logo] Moved issue to ${doneStateId ? "Done" : "In Review"}`);
      } catch (err) {
        console.error(`[process-logo] Failed to update issue state:`, err);
      }
    } else {
      console.log(`[process-logo] Merge failed, leaving ${issueIdentifier} in its current state`);
    }

    console.log(
      mergeError
        ? `[process-logo] PR left open (merge failed): ${prUrl}`
        : `[process-logo] PR merged: ${prUrl}`
    );
    return prUrl;
  } catch (err) {
    // Update comment with error
    const errorMessage = err instanceof Error ? err.message : String(err);
    console.error(`[process-logo] Failed for ${slug}:`, err);

    if (commentId) {
      await updateComment(
        commentId,
        `**Logo Agent** — failed ❌\n\n**Error:** ${errorMessage}`
      );
    }

    throw err;
  }
}
