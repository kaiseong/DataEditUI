"use client";

import type { Dispatch, RefObject, SetStateAction } from "react";
import {
  archiveSegmentationTemplate,
  listSegmentationTemplates,
  restoreSegmentationTemplate,
  saveSegmentationTemplate,
  type SegmentationScope,
  type SegmentationTemplate,
  type SegmentationTemplateInput,
} from "@/lib/segmentation-api";
import {
  emptySegmentationDraft,
  type SegmentationDraft,
} from "@/lib/segmentation-draft";
import {
  keepTemplateBase,
  templateCamerasSignature,
  writeTemplateBase,
  type TemplateStanding,
} from "@/lib/segmentation-unsaved";
import type { Profile } from "@/lib/workbench-api";
import type { SharedRender } from "./shared-apply";
import { errorText, showFailure } from "./support";
import type { Review } from "./workflow-support";
import { doneNotice } from "./use-notice-placement";

/**
 * Step 1's template actions: open, save, archive, list the archived and
 * restore. It calls no hooks: the functions are made again on every render from
 * the values given.
 */
export function useTemplateActions({
  standing,
  templates,
  templateId,
  templateName,
  activeTemplate,
  templateInput,
  archivedTemplates,
  currentProfile,
  openProfileDialog,
  scope,
  datasetId,
  mounted,
  run,
  setTemplates,
  setArchivedTemplates,
  setTemplateId,
  setTemplateName,
  setTemplateMatches,
  setTemplateBase,
  setCameraDrafts,
  setEpisodeDrafts,
  setRepresentative,
  setEditorRevision,
  setCameras,
  setSameSetup,
  setSharedRender,
  setReview,
  setMessage,
  setShownFailure,
}: {
  standing: TemplateStanding;
  templates: SegmentationTemplate[];
  templateId: string;
  templateName: string;
  activeTemplate: SegmentationTemplate | undefined;
  templateInput: SegmentationTemplateInput | null;
  archivedTemplates: SegmentationTemplate[] | null;
  currentProfile: Profile | null;
  openProfileDialog: () => void;
  scope: SegmentationScope;
  datasetId: string;
  mounted: RefObject<boolean>;
  run: (action: () => Promise<void>) => Promise<void>;
  setTemplates: Dispatch<SetStateAction<SegmentationTemplate[]>>;
  setArchivedTemplates: Dispatch<SetStateAction<SegmentationTemplate[] | null>>;
  setTemplateId: Dispatch<SetStateAction<string>>;
  setTemplateName: Dispatch<SetStateAction<string>>;
  setTemplateMatches: Dispatch<SetStateAction<boolean | null>>;
  setTemplateBase: Dispatch<
    SetStateAction<{ id: string; signature: string } | null>
  >;
  setCameraDrafts: Dispatch<SetStateAction<Record<string, SegmentationDraft>>>;
  setEpisodeDrafts: Dispatch<SetStateAction<Record<string, SegmentationDraft>>>;
  setRepresentative: Dispatch<SetStateAction<number>>;
  setEditorRevision: Dispatch<SetStateAction<number>>;
  setCameras: Dispatch<SetStateAction<string[]>>;
  setSameSetup: Dispatch<SetStateAction<boolean>>;
  setSharedRender: Dispatch<SetStateAction<SharedRender>>;
  setReview: Dispatch<SetStateAction<Review | null>>;
  setMessage: Dispatch<SetStateAction<string | null>>;
  setShownFailure: Dispatch<SetStateAction<string | null>>;
}) {
  /** Open a saved template in step 1 (false: kept the unsaved changes instead). */
  function applyTemplate(id: string): boolean {
    if (
      standing === "unsaved" &&
      !window.confirm(
        "1단계에서 저장하지 않은 변경이 있습니다. 다른 템플릿을 열면 그 변경은 사라집니다. 열까요?",
      )
    )
      return false;
    const selected = templates.find((item) => item.id === id);
    setTemplateId(id);
    setEpisodeDrafts({});
    setReview(null);
    setSameSetup(false);
    setTemplateMatches(null);
    setTemplateBase(
      selected && currentProfile
        ? {
            id,
            signature: keepTemplateBase(
              currentProfile.id,
              id,
              templateCamerasSignature(selected.cameras),
            ),
          }
        : null,
    );
    if (!selected) return true;
    setTemplateName(selected.name);
    // Open on the episode the template was saved from, so its points and
    // boxes show where they were drawn.
    const sources = selected.cameras
      .map((item) => item.source_episode_index)
      .filter(
        (episode): episode is number =>
          typeof episode === "number" &&
          scope.episodes.some((entry) => entry.episode_index === episode),
      );
    if (sources.length)
      setRepresentative(
        sources
          .slice()
          .sort(
            (a, b) =>
              sources.filter((value) => value === b).length -
                sources.filter((value) => value === a).length || a - b,
          )[0],
      );
    setSharedRender((current) => ({
      ...current,
      edge_margin_px: selected.cameras[0]?.edge_margin_px ?? 0,
    }));
    setCameraDrafts(
      Object.fromEntries(
        selected.cameras.map((item) => [
          item.video_key,
          {
            ...emptySegmentationDraft(),
            mode: item.mode ?? "protect_foreground",
            camera_mode: item.camera_mode,
            edge_margin_px: item.edge_margin_px ?? 0,
            prompts: item.prompts,
            corrections: item.corrections,
            manual_regions: item.manual_regions,
          },
        ]),
      ),
    );
    setEpisodeDrafts(
      Object.fromEntries(
        selected.cameras
          .filter(
            (item) =>
              item.source_episode_index !== undefined &&
              item.source_episode_index !== null,
          )
          .map((item) => [
            `${item.video_key}:${item.source_episode_index}`,
            {
              ...emptySegmentationDraft(),
              mode: item.mode ?? "protect_foreground",
              camera_mode: item.camera_mode,
              edge_margin_px: item.edge_margin_px ?? 0,
              prompts: item.prompts,
              corrections: item.corrections,
              manual_regions: item.manual_regions,
            },
          ]),
      ),
    );
    setCameras(
      selected.cameras
        .map((item) => item.video_key)
        .filter((key) => scope.video_keys.includes(key)),
    );
    setEditorRevision((value) => value + 1);
    return true;
  }

  async function saveTemplate() {
    if (!currentProfile) {
      openProfileDialog();
      return;
    }
    const name = templateName.trim();
    if (
      templateId &&
      standing === "updated" &&
      !window.confirm(
        `템플릿 “${activeTemplate?.name ?? name}”은(는) 3단계 ‘공통 설정에도 반영’ 등으로 바뀌었습니다. 1단계 화면에 그 변경이 없으면 저장할 때 템플릿에서 빠져 다음 작업 묶음부터 쓰이지 않습니다. 그래도 저장할까요?`,
      )
    )
      return;
    const sameName = templates.find(
      (item) => item.name === name && item.id !== templateId,
    );
    if (
      sameName &&
      !window.confirm(
        templateId
          ? `“${name}” 이름의 다른 템플릿이 이미 있습니다. 이 템플릿도 같은 이름으로 저장할까요?`
          : `“${name}” 이름의 템플릿이 이미 있습니다. 새 템플릿으로 하나 더 저장할까요? 기존 템플릿을 고치려면 목록에서 먼저 고르세요.`,
      )
    )
      return;
    await run(async () => {
      if (!templateInput)
        throw new Error(
          "최소 한 카메라에서 남길 객체 또는 제거할 객체의 SAM 힌트를 지정하세요.",
        );
      const saved = await saveSegmentationTemplate(
        templateInput,
        templateId || undefined,
      );
      setTemplates((items) => [
        ...items.filter((item) => item.id !== saved.id),
        saved,
      ]);
      setTemplateId(saved.id);
      setTemplateMatches(true);
      const signature = templateCamerasSignature(saved.cameras);
      writeTemplateBase(currentProfile.id, saved.id, signature);
      setTemplateBase({ id: saved.id, signature });
      setMessage(
        doneNotice(
          "카메라 템플릿을 서버에 저장했습니다. 일괄 작업은 저장된 설정을 사용합니다.",
        ),
      );
    });
  }

  /** "보관": the template leaves the list; its batches keep their own copy. */
  async function archiveTemplate() {
    const template = templates.find((item) => item.id === templateId);
    if (!template || !currentProfile) return;
    if (
      !window.confirm(
        `템플릿 “${template.name}”을(를) 보관할까요? 목록에서만 빠지고 지워지지 않습니다. 이 템플릿으로 만든 작업 묶음과 승인은 그대로이며, '보관된 템플릿'에서 되살릴 수 있습니다.`,
      )
    )
      return;
    await run(async () => {
      await archiveSegmentationTemplate(template.id, currentProfile.id);
      setTemplates((items) => items.filter((item) => item.id !== template.id));
      setArchivedTemplates((items) =>
        items === null
          ? null
          : [{ ...template, archived_at: new Date().toISOString() }, ...items],
      );
      setTemplateId("");
      setTemplateMatches(null);
      setTemplateBase(null);
      setMessage(
        doneNotice(
          `템플릿 “${template.name}”을(를) 보관했습니다. 화면의 설정은 새 템플릿으로 남아 있습니다.`,
        ),
      );
    });
  }

  async function loadArchivedTemplates() {
    if (!currentProfile || archivedTemplates !== null) return;
    try {
      const result = await listSegmentationTemplates(currentProfile.id, {
        archived: true,
      });
      if (mounted.current)
        setArchivedTemplates(
          result.templates.filter((item) => item.dataset_id === datasetId),
        );
    } catch (error) {
      if (mounted.current)
        showFailure(errorText(error), setMessage, setShownFailure);
    }
  }

  /** "되살리기": an archived template is listed again as it was. */
  async function restoreTemplate(template: SegmentationTemplate) {
    if (!currentProfile) return;
    await run(async () => {
      const restored = await restoreSegmentationTemplate(
        template.id,
        currentProfile.id,
      );
      setArchivedTemplates((items) =>
        (items ?? []).filter((item) => item.id !== template.id),
      );
      setTemplates((items) => [
        restored,
        ...items.filter((item) => item.id !== restored.id),
      ]);
      setMessage(
        doneNotice(
          `템플릿 “${restored.name}”을(를) 되살렸습니다. 템플릿 목록에서 고를 수 있습니다.`,
        ),
      );
    });
  }

  return {
    applyTemplate,
    saveTemplate,
    archiveTemplate,
    loadArchivedTemplates,
    restoreTemplate,
  };
}
