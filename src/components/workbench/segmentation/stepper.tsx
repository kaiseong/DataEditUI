"use client";

export type SegmentationStep = 1 | 2 | 3;

export const SEGMENTATION_STEPS: ReadonlyArray<{
  step: SegmentationStep;
  label: string;
}> = [
  { step: 1, label: "영역 설정" },
  { step: 2, label: "범위 선택" },
  { step: 3, label: "검토·출력" },
];

type Props = {
  step: SegmentationStep;
  onStep: (step: SegmentationStep) => void;
  /** One short status line under each step (template name, selection size, approvals). */
  hints: Record<SegmentationStep, string>;
};

/** The one numbering of the segmentation workflow; every step stays reachable. */
export function SegmentationStepper({ step, onStep, hints }: Props) {
  return (
    <nav
      className="segmentation-stepper"
      aria-label="영역 분할 단계"
      data-keeps-object-edit
    >
      <ol>
        {SEGMENTATION_STEPS.map((item) => (
          <li key={item.step}>
            <button
              type="button"
              aria-current={item.step === step ? "step" : undefined}
              onClick={() => onStep(item.step)}
            >
              <b aria-hidden>{item.step}</b>
              <span>
                {item.label}
                <small>{hints[item.step]}</small>
              </span>
            </button>
          </li>
        ))}
      </ol>
    </nav>
  );
}
