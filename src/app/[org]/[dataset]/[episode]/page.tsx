import { notFound } from "next/navigation";
import { isWorkbenchSegment } from "@/lib/workbench-navigation";
import { REGISTERED_DATASET_ORG } from "@/utils/versionUtils";
import EpisodeViewer from "./episode-viewer";
import { Suspense } from "react";

export const dynamic = "force-dynamic";

export async function generateMetadata({
  params,
}: {
  params: Promise<{ org: string; dataset: string; episode: string }>;
}) {
  const { org, dataset, episode } = await params;
  // The address of a library dataset holds only its id: the viewer writes the
  // title with the name.
  if (org === REGISTERED_DATASET_ORG) return {};
  return {
    title: `${org}/${dataset} | episode ${episode}`,
  };
}

export default async function EpisodePage({
  params,
}: {
  params: Promise<{ org: string; dataset: string; episode: string }>;
}) {
  // episode is like 'episode_1'
  const { org, dataset, episode } = await params;
  // /library/x/episode_0 is a mistyped workbench address.
  if (isWorkbenchSegment(org)) notFound();
  const episodeNumber = Number(episode.replace(/^episode_/, ""));
  return (
    <Suspense fallback={null}>
      <EpisodeViewer org={org} dataset={dataset} episodeId={episodeNumber} />
    </Suspense>
  );
}
