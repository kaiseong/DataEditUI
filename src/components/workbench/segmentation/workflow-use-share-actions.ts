"use client";

import type { Dispatch, RefObject, SetStateAction } from "react";
import {
  attachSegmentationBatchPreview,
  batchItemPreviewKey,
  createSegmentationPreview,
  getSegmentationBatch,
  getSegmentationPreview,
  saveSegmentationTemplate,
  type ConfirmedSegmentationObject,
  type SegmentationBatch,
  type SegmentationBatchItem,
  type SegmentationTemplate,
} from "@/lib/segmentation-api";
import {
  mergeBatchSummary,
  shareObjectCorrections,
  shareObjectDefinition,
  type SegmentationDraft,
} from "@/lib/segmentation-draft";
import type { StoredShareRetry } from "@/lib/segmentation-location";
import {
  keepTemplateBase,
  templateCamerasSignature,
} from "@/lib/segmentation-unsaved";
import type { Profile } from "@/lib/workbench-api";
import type { BulkRun } from "./batch-progress";
import { errorText } from "./support";
import { keepShareRetry, leftovers, shareMessage } from "./workflow-support";

/**
 * Step 3's share of an object saved on the reviewed episode: to the template
 * and the camera's other episodes, and again to the ones left. It calls no
 * hooks: the functions are made again on every render from the values given.
 */
export function useShareActions({
  batch,
  currentProfile,
  templates,
  sharable,
  shareRetry,
  run,
  startBulk,
  reloadBatch,
  bulkStop,
  mounted,
  reviewDrafts,
  setBatch,
  setBulk,
  setTemplates,
  setSharable,
  setMessage,
}: {
  batch: SegmentationBatch | null;
  currentProfile: Profile | null;
  templates: SegmentationTemplate[];
  sharable: {
    item: SegmentationBatchItem;
    object: ConfirmedSegmentationObject;
  } | null;
  shareRetry: ({ batchId: string } & StoredShareRetry) | null;
  run: (action: () => Promise<void>) => Promise<void>;
  startBulk: (label: string, total: number) => (done: number) => void;
  reloadBatch: (batchId: string, profileId: string) => Promise<void>;
  bulkStop: RefObject<boolean>;
  mounted: RefObject<boolean>;
  reviewDrafts: RefObject<Record<string, SegmentationDraft>>;
  setBatch: Dispatch<SetStateAction<SegmentationBatch | null>>;
  setBulk: Dispatch<SetStateAction<BulkRun | null>>;
  setTemplates: Dispatch<SetStateAction<SegmentationTemplate[]>>;
  setSharable: Dispatch<
    SetStateAction<{
      item: SegmentationBatchItem;
      object: ConfirmedSegmentationObject;
    } | null>
  >;
  setMessage: Dispatch<SetStateAction<string | null>>;
}) {
  /**
   * New previews with the shared object for the given items, one by one with
   * progress; an item that fails is skipped and kept for "다시 반영", and
   * "멈추기" or leaving the page leaves the rest for it too (kept for the
   * batch in the tab, so it is offered again when the batch is opened).
   */
  async function shareToItems(
    object: ConfirmedSegmentationObject,
    targets: SegmentationBatchItem[],
  ): Promise<{
    applied: number;
    revoked: number;
    left: string[];
    failures: string[];
  }> {
    if (!batch || !currentProfile)
      return { applied: 0, revoked: 0, left: [], failures: [] };
    const batchId = batch.id;
    const profileId = currentProfile.id;
    let applied = 0;
    let revoked = 0;
    const left: string[] = [];
    const failures: string[] = [];
    const report = startBulk("반영", targets.length);
    try {
      for (const [index, other] of targets.entries()) {
        if (bulkStop.current || !mounted.current) {
          left.push(...targets.slice(index).map((entry) => entry.id));
          break;
        }
        try {
          let spec = other.spec;
          // The batch leaves out photo backgrounds; the preview keeps them
          // (a spec without a solid background may be one).
          if (
            !["black", "white", "gray"].includes(spec?.render_mode ?? "") &&
            other.preview_id &&
            other.job_status === "succeeded"
          )
            spec = (await getSegmentationPreview(other.preview_id, profileId))
              .spec;
          if (!spec) throw new Error("작업 설정을 읽지 못했습니다.");
          const prompts = shareObjectDefinition(spec.prompts, object);
          if (prompts) {
            const job = await createSegmentationPreview(
              profileId,
              batchItemPreviewKey(batchId, other.id),
              {
                ...spec,
                prompts,
                corrections: shareObjectCorrections(
                  spec.corrections ?? [],
                  object,
                ),
                selected_candidate_ids: [],
                source_preview_id: undefined,
              },
            );
            const summary = await attachSegmentationBatchPreview(
              batchId,
              other.id,
              profileId,
              job.id,
              "summary",
            );
            if (mounted.current)
              setBatch((current) =>
                current ? mergeBatchSummary(current, summary) : current,
              );
            // an editor opened earlier for this episode would show its pre-share draft
            delete reviewDrafts.current[other.id];
            applied += 1;
            if (other.review_status === "approved") revoked += 1;
          }
        } catch (error) {
          left.push(other.id);
          failures.push(`Episode ${other.episode_index}: ${errorText(error)}`);
        }
        report(index + 1);
      }
    } finally {
      if (mounted.current) setBulk(null);
    }
    // The binds answered with summaries, which carry no group counts.
    await reloadBatch(batchId, profileId);
    return { applied, revoked, left, failures };
  }

  /** Apply a corrected object to the template and the other episodes too. */
  async function shareObject() {
    if (!sharable || !batch || !currentProfile) return;
    const { item, object } = sharable;
    await run(async () => {
      const template = templates.find(
        (entry) => entry.id === batch.template_id,
      );
      if (template) {
        // Step 1 holds the template as it was before this share: kept as the
        // version it took, so step 1 is not said to hold unsaved changes and
        // saving it asks first (it would undo the share in the template).
        keepTemplateBase(
          currentProfile.id,
          template.id,
          templateCamerasSignature(template.cameras),
        );
        const saved = await saveSegmentationTemplate(
          {
            profile_id: currentProfile.id,
            name: template.name,
            dataset_id: template.dataset_id,
            fingerprint: template.fingerprint,
            metadata_revision: template.metadata_revision,
            cameras: template.cameras.map((camera) =>
              camera.video_key === item.video_key
                ? {
                    ...camera,
                    prompts:
                      shareObjectDefinition(camera.prompts, object) ??
                      camera.prompts,
                  }
                : camera,
            ),
          },
          template.id,
        );
        setTemplates((items) =>
          items.map((entry) => (entry.id === saved.id ? saved : entry)),
        );
      }
      // Every spec comes from one full read (summary polls carry none).
      const full = await getSegmentationBatch(batch.id, currentProfile.id);
      // An earlier share's leftovers give way to this one's.
      keepShareRetry(currentProfile.id, batch.id, null);
      const outcome = await shareToItems(
        object,
        full.items.filter(
          (other) => other.id !== item.id && other.video_key === item.video_key,
        ),
      );
      setSharable(null);
      keepShareRetry(currentProfile.id, batch.id, leftovers(object, outcome));
      setMessage(shareMessage(object.name, !!template, outcome));
    });
  }

  /** "남은 영상에 다시 반영": the episodes a share failed on or did not reach. */
  async function retryShare() {
    if (!shareRetry || !batch || !currentProfile) return;
    if (shareRetry.batchId !== batch.id) return;
    const { object, itemIds } = shareRetry;
    await run(async () => {
      const full = await getSegmentationBatch(batch.id, currentProfile.id);
      // Taken on now; what is still left is kept again at the end.
      keepShareRetry(currentProfile.id, batch.id, null);
      const outcome = await shareToItems(
        object,
        full.items.filter((other) => itemIds.includes(other.id)),
      );
      keepShareRetry(currentProfile.id, batch.id, leftovers(object, outcome));
      setMessage(shareMessage(object.name, false, outcome));
    });
  }

  return {
    shareObject,
    retryShare,
  };
}
