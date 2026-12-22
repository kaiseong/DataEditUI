import { expect, test } from "bun:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { MemberPicker } from "../member-picker";

const props = {
  candidates: [
    { sample_id: "s", candidate_id: "1" },
    { sample_id: "s", candidate_id: "2" },
  ],
  onChange: () => {},
  candidateSample: null,
  profileId: "p",
  attention: 0,
};

const render = (value: string) =>
  renderToStaticMarkup(createElement(MemberPicker, { ...props, value }));

test("the chosen candidate is marked by aria-checked on token-styled options", () => {
  const html = render("2");
  expect(html).not.toContain("data-needs-choice");
  const options = html.split("<button").slice(1);
  expect(options).toHaveLength(2);
  for (const option of options) {
    expect(option).toContain('class="segmentation-member-picker__option"');
  }
  expect(options[0]).toContain('aria-checked="false"');
  expect(options[1]).toContain('aria-checked="true"');
  // Colours come from the theme tokens in CSS, not dark-only utilities.
  expect(html).not.toMatch(/text-cyan|bg-cyan|border-white/);
});

test("a group without a chosen candidate asks for one", () => {
  const html = render("");
  expect(html).toContain('data-needs-choice="true"');
  expect(html).toContain("Labeling 전에 보정할 후보를 고르세요");
  expect(html).not.toContain('aria-checked="true"');
});

test("the only candidate is shown with its object, not as a dead button", () => {
  const html = renderToStaticMarkup(
    createElement(MemberPicker, {
      ...props,
      candidates: [{ sample_id: "s", candidate_id: "6-1" }],
      value: "6-1",
      objectNames: { 6: "yellow" },
    }),
  );
  expect(html).not.toContain("<button");
  expect(html).not.toContain("disabled");
  expect(html).toContain("후보가 하나라 고르지 않아도 됩니다");
  expect(html).toContain("yellow(6) · 후보 1");
});

test("each candidate says which object it belongs to", () => {
  const html = renderToStaticMarkup(
    createElement(MemberPicker, {
      ...props,
      candidates: [
        { sample_id: "s", candidate_id: "6-3" },
        { sample_id: "s", candidate_id: "6-4" },
      ],
      value: "",
      objectNames: { 6: "plug" },
    }),
  );
  const options = html.split("<button").slice(1);
  expect(options).toHaveLength(2);
  expect(options[0]).toContain("plug(6) · 후보 3");
  expect(options[1]).toContain("plug(6) · 후보 4");
  expect(html).not.toContain("disabled");
});
