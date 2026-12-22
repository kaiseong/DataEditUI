import { notFound, redirect } from "next/navigation";
import { isWorkbenchSegment } from "@/lib/workbench-navigation";

export default async function DatasetRootPage({
  params,
}: {
  params: Promise<{ org: string; dataset: string }>;
}) {
  const { org, dataset } = await params;
  // /jobs/abc is a mistyped workbench address, not a Hugging Face dataset.
  if (isWorkbenchSegment(org)) notFound();
  const episodeN =
    process.env.EPISODES?.split(/\s+/)
      .map((x) => parseInt(x.trim(), 10))
      .filter((x) => !isNaN(x))[0] ?? 0;

  redirect(`/${org}/${dataset}/episode_${episodeN}`);
}
