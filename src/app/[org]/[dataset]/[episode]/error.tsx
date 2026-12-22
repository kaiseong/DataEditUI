"use client";

import React from "react";
import { ViewerError } from "@/components/viewer-error";

export default function Error({
  error,
  reset,
}: {
  error: Error & { digest?: string };
  reset: () => void;
}) {
  return (
    <ViewerError
      title="화면을 표시하지 못했습니다"
      message={error.message}
      onRetry={() => reset()}
    />
  );
}
