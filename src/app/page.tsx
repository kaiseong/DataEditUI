import { redirect } from "next/navigation";

/**
 * The workbench starts at the library, as Caddy's rewrite of "/" does; a
 * Hugging Face dataset opens from /viewer.
 */
export default function Home() {
  redirect("/library");
}
