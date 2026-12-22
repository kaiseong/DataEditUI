"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useId, useState, type FormEvent } from "react";
import { LuCloudDownload, LuGlobe, LuInfo, LuSearch } from "react-icons/lu";
import HfAuthButton from "@/components/hf-auth-button";
import { WorkbenchBand } from "@/components/workbench/workbench-band";
import { hfViewerPath } from "@/lib/hf-viewer-path";

/**
 * Opens a Hugging Face dataset in the episode viewer without importing it.
 * Library datasets open from the library; this page is for a quick
 * look at one that is only on Hugging Face.
 */
export default function HuggingFaceViewerPage() {
  const router = useRouter();
  const [text, setText] = useState("");
  const [problem, setProblem] = useState<string | null>(null);
  const problemId = useId();

  function open(event: FormEvent) {
    event.preventDefault();
    const path = hfViewerPath(text);
    if (!path) {
      setProblem(
        "'조직/데이터셋' 형식(예: lerobot/pusht)이나 Hugging Face 데이터셋 주소를 입력하세요.",
      );
      return;
    }
    setProblem(null);
    router.push(path);
  }

  return (
    <div className="workbench-page">
      <WorkbenchBand title="Hugging Face 데이터셋 보기" />

      {/* One sheet: the notices, the field with 열기, sign-in. */}
      <div className="hf-viewer-sheet">
        <div className="hf-trust-note">
          <LuInfo aria-hidden />
          <span>
            NAS로 가져오지 않은 Hugging Face 데이터셋을 에피소드 보기로 바로
            엽니다. 라이브러리에 있는 데이터셋은 라이브러리에서 여세요.
          </span>
        </div>

        <div className="hf-trust-note">
          <LuGlobe aria-hidden />
          <span>
            영상과 데이터를 Hugging Face에서 바로 읽으므로 외부망이 필요합니다.
            비공개 데이터셋은 아래 로그인 버튼으로 Hugging Face에 로그인한 뒤
            열립니다. 버튼이 보이지 않으면 이 서버에는 로그인이 설정되어 있지
            않습니다.
          </span>
        </div>

        <form className="library-toolbar" onSubmit={open} role="search">
          <label className="library-search">
            <LuSearch aria-hidden />
            <span className="sr-only">Hugging Face 데이터셋</span>
            <input
              value={text}
              onChange={(event) => {
                setText(event.target.value);
                setProblem(null);
              }}
              placeholder="조직/데이터셋 또는 huggingface.co 주소"
              maxLength={300}
              autoComplete="off"
              aria-invalid={problem ? true : undefined}
              aria-describedby={problem ? problemId : undefined}
            />
          </label>
          <button
            type="submit"
            className="workbench-button workbench-button--primary"
          >
            열기
          </button>
        </form>
        {problem && (
          <p id={problemId} className="hf-viewer-problem" role="alert">
            {problem}
          </p>
        )}
        <div className="hf-viewer-auth">
          <HfAuthButton variant="ghost" />
        </div>

        <div className="hf-trust-note">
          <LuCloudDownload aria-hidden />
          <span>
            합치기·검증·영역 분할 같은 작업에 쓰려면{" "}
            <Link className="underline" href="/library?source=hf">
              라이브러리의 Hugging Face 탭
            </Link>
            에서 NAS로 가져오세요.
          </span>
        </div>
      </div>
    </div>
  );
}
