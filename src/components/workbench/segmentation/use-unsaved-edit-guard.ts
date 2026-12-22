"use client";

import { useEffect, useId, useState, type RefObject } from "react";
import { useBeforeUnloadWarning } from "@/lib/use-before-unload-warning";

/**
 * Set while a held action is repeated. Shared by every editor on the page, so
 * another editor's guard does not hold the same action again (its unsaved
 * edit stays in this browser's temporary storage too).
 */
let replayingLeave = false;

/** Each select's value before the user changed it (focus, press or key). */
const selectValues = new WeakMap<HTMLSelectElement, string>();

/**
 * The unsaved object edits on the page, by editor: what each one is. Only one
 * editor's guard holds an action (and its dialog saves only that edit), so
 * the dialog names the others, which stay unsaved.
 */
const unsavedEdits = new Map<string, string>();

/** An action the guard held back: repeating it does what the user asked. */
type Held = {
  repeat: () => void;
  /** An object save is running: repeat the action once it is saved. */
  waitForSave: boolean;
  /** The dialog's save did not go through. */
  saveFailed: boolean;
  /** Other editors' unsaved edits when the action was held. */
  others: string[];
  /** The control that was pressed or changed: 머물기 gives it the focus back. */
  from: HTMLElement;
};

/** A held click or select change, waiting for the user's choice or a save. */
export type HeldLeave = {
  /** An object save is running; the action goes on by itself after it. */
  waiting: boolean;
  /**
   * "Save and go on" did not save (the editor's check or the server refused,
   * or the user said no to a question): the dialog stays to say so, also
   * for an editor whose tab is not shown.
   */
  saveFailed: boolean;
  /** Other editors' unsaved edits (episode · camera · object), not saved here. */
  others: string[];
  /** Save the edit, then go on; a failed save keeps the dialog open. */
  saveAndGo: (() => void) | null;
  /** Go on without saving (the edit stays in the browser). */
  go: () => void;
  stay: () => void;
};

/**
 * Whether a held action is being repeated now: an editor's own handler then
 * goes on without asking again ("저장하지 않고 계속" was chosen).
 */
export function isReplayingLeave(): boolean {
  return replayingLeave;
}

function repeat(action: Held) {
  replayingLeave = true;
  try {
    action.repeat();
  } finally {
    replayingLeave = false;
  }
}

/**
 * Warn before leaving with an unsaved object edit (or while one is saving):
 * on page unload, and on clicks/selects outside the editor, which is marked
 * with `data-object-editor` (the dataset/camera pickers live outside it).
 * Controls that never touch the edit (camera tabs, the stepper, the apply
 * results, the narrow rail's menu buttons) carry `data-keeps-object-edit`
 * and are let through. A part that only shows what is going on (the rail's
 * job panel, a job notice) carries `data-keeps-object-edit="buttons"`: only
 * its buttons are let through, its links and selects are held like any other.
 *
 * A click on a button or link, or a new select value (put back until the
 * user decides), is held and returned for a dialog: save and go on, go on,
 * stay. While a save runs the dialog says so and the action goes on by
 * itself once the save is through; a failed save asks again (the dialog's
 * own save also says it failed). `what` names this editor's edit in the
 * dialogs of the others.
 *
 * Inside the editor (`editor`), a control that opens another object (its
 * chips, + 객체 추가, 객체 복제, …) carries `data-leaves-object-edit` and is
 * held the same way, by this editor's guard only. A control that is gone
 * once its object is saved (객체 복제) names its action there instead
 * (`data-leaves-object-edit="duplicate"`): `actions` then repeats it with
 * what is on screen after the save.
 */
export function useUnsavedEditGuard(
  dirty: boolean,
  saving: boolean,
  save?: () => Promise<boolean>,
  what = "",
  editorRef?: RefObject<HTMLElement | null>,
  actions?: RefObject<Record<string, () => void>>,
): HeldLeave | null {
  const [held, setHeld] = useState<Held | null>(null);
  const editor = useId();

  useEffect(() => {
    // A save under way is not left unsaved.
    if (!dirty || saving) return;
    unsavedEdits.set(editor, what);
    return () => {
      unsavedEdits.delete(editor);
    };
  }, [editor, dirty, saving, what]);

  useEffect(() => {
    const remember = (event: Event) => {
      if (event.target instanceof HTMLSelectElement)
        selectValues.set(event.target, event.target.value);
    };
    const kinds = ["focusin", "pointerdown", "keydown"] as const;
    for (const kind of kinds) document.addEventListener(kind, remember, true);
    return () => {
      for (const kind of kinds)
        document.removeEventListener(kind, remember, true);
    };
  }, []);

  useBeforeUnloadWarning(dirty || saving);

  useEffect(() => {
    const others = () =>
      [...unsavedEdits]
        .filter(([key]) => key !== editor)
        .map(([, label]) => label);
    const guard = (event: Event) => {
      const element = event.target instanceof Element ? event.target : null;
      if (replayingLeave || (!dirty && !saving) || !element) return;
      // One of this editor's controls that leaves the open object.
      const leaving = element.closest("[data-leaves-object-edit]");
      const ownLeaving = !!leaving && !!editorRef?.current?.contains(leaving);
      const kept = ownLeaving
        ? null
        : element.closest<HTMLElement>(
            "[data-object-editor],[data-keeps-object-edit]",
          );
      const buttonsOnly = kept?.dataset.keepsObjectEdit === "buttons";
      if (kept && !buttonsOnly) return;
      if (event.type === "change") {
        if (!(element instanceof HTMLSelectElement)) return;
        event.stopImmediatePropagation();
        const select = element;
        const chosen = select.value;
        const before = selectValues.get(select);
        if (before !== undefined) select.value = before;
        setHeld({
          repeat: () => {
            select.value = chosen;
            selectValues.set(select, chosen);
            select.dispatchEvent(new Event("change", { bubbles: true }));
          },
          waitForSave: saving,
          saveFailed: false,
          others: others(),
          from: select,
        });
        return;
      }
      const control = element.closest(buttonsOnly ? "a" : "a,button");
      if (!(control instanceof HTMLElement)) return;
      event.preventDefault();
      event.stopImmediatePropagation();
      const named = ownLeaving
        ? leaving?.getAttribute("data-leaves-object-edit")
        : null;
      setHeld({
        repeat:
          named && actions?.current[named]
            ? () => actions.current[named]?.()
            : () => control.click(),
        waitForSave: saving,
        saveFailed: false,
        others: others(),
        from: control,
      });
    };
    document.addEventListener("change", guard, true);
    document.addEventListener("click", guard, true);
    return () => {
      document.removeEventListener("change", guard, true);
      document.removeEventListener("click", guard, true);
    };
  }, [dirty, saving, editor, editorRef, actions]);

  useEffect(() => {
    if (!held?.waitForSave || saving) return;
    if (dirty) {
      // Not saved (the editor says why): the user chooses again.
      setHeld((current) => current && { ...current, waitForSave: false });
      return;
    }
    // Go on once the saved objects are on screen: the handlers read them.
    const timer = window.setTimeout(() => {
      setHeld(null);
      repeat(held);
    }, 0);
    return () => window.clearTimeout(timer);
  }, [held, saving, dirty]);

  if (!held) return null;
  return {
    waiting: held.waitForSave,
    saveFailed: held.saveFailed,
    others: held.others,
    go: () => {
      setHeld(null);
      repeat(held);
    },
    stay: () => {
      setHeld(null);
      // The dialog leaves the page without closing (it is unmounted), so the
      // focus would fall to the page: give it back to the control that was
      // pressed, or to the editor (its frame picture) when that is gone or
      // was a picker (a select outside the editor: its arrow keys would
      // change the episode again and the editor's keys would not reach), so
      // Ctrl+Z / Ctrl+Y work at once. After the dialog
      // is gone: a modal dialog keeps the focus inside itself.
      const back =
        held.from.isConnected && !(held.from instanceof HTMLSelectElement)
          ? held.from
          : editorRef?.current?.querySelector<HTMLElement>("[tabindex='0']");
      window.setTimeout(() => back?.focus({ preventScroll: true }), 0);
    },
    saveAndGo: save
      ? () => {
          setHeld(
            (current) =>
              current && { ...current, waitForSave: true, saveFailed: false },
          );
          // Not saved: the edit stays open and the dialog stays to say so
          // (the editor's message may be in a camera tab not shown).
          const failed = () =>
            setHeld(
              (current) =>
                current && {
                  ...current,
                  waitForSave: false,
                  saveFailed: true,
                },
            );
          void save().then((saved) => {
            if (!saved) failed();
          }, failed);
        }
      : null,
  };
}
