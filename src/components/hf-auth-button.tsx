"use client";

import React, { useEffect, useRef, useState } from "react";
import { useAuth } from "@/context/auth-context";

// `ghost`  — a quiet inline cyan link, sized to the surrounding body copy
//           (the /viewer page, next to its dataset field).
// `tab`    — a quiet 32px button on the episode viewer's tab bar, like the
//           links registered datasets show there.
type Variant = "ghost" | "tab";

// Slot height per variant. Matches the variant's rendered button so the
// pre-config placeholder (when isAuthAvailable hasn't resolved yet) and the
// signed-in/signed-out states all occupy exactly the same vertical space —
// no layout shift on auth state changes. `tab` is the tab bar's control
// height.
const SLOT_HEIGHT: Record<Variant, string> = {
  ghost: "h-7",
  tab: "h-8",
};

interface HfAuthButtonProps {
  variant?: Variant;
}

export default function HfAuthButton({ variant = "ghost" }: HfAuthButtonProps) {
  const { oauth, isAuthAvailable, signIn, signOut } = useAuth();

  // Stable slot — auth state resolves async on mount (config fetch, then
  // localStorage rehydrate), so the rendered control changes from
  // null → signed-out → signed-in. Reserve the height so the surrounding
  // layout doesn't reflow each time.
  if (!isAuthAvailable) {
    return (
      <span aria-hidden className={`inline-block ${SLOT_HEIGHT[variant]}`} />
    );
  }

  if (oauth) {
    const name =
      oauth.userInfo?.preferred_username ?? oauth.userInfo?.name ?? null;
    const avatar = oauth.userInfo?.picture;
    return (
      <SignedInMenu
        name={name}
        avatar={avatar}
        onSignOut={signOut}
        variant={variant}
      />
    );
  }

  if (variant === "ghost") {
    return (
      <button
        onClick={signIn}
        title="Hugging Face에 로그인해 비공개 데이터셋을 엽니다"
        className="cursor-pointer inline-flex items-center h-7 gap-1.5 text-sm tracking-wide text-[var(--accent)] hover:text-[var(--text-primary)] transition-colors rounded-md"
      >
        <span aria-hidden>🤗</span>
        <span>비공개 데이터셋용 Hugging Face 로그인</span>
        <span aria-hidden className="opacity-60">
          →
        </span>
      </button>
    );
  }

  return (
    <button
      onClick={signIn}
      title="Hugging Face에 로그인해 비공개 데이터셋을 엽니다"
      className="cursor-pointer inline-flex items-center h-8 gap-1.5 rounded-md px-3 text-sm font-medium text-[var(--on-glass-2)] hover:bg-[var(--nav-hover)] hover:text-[var(--on-glass)] transition-colors"
    >
      <span aria-hidden>🤗</span>
      <span>HF 로그인</span>
    </button>
  );
}

function SignedInMenu({
  name,
  avatar,
  onSignOut,
  variant,
}: {
  /** The Hugging Face user name; null when the account gave none. */
  name: string | null;
  avatar?: string;
  onSignOut: () => void;
  variant: Variant;
}) {
  const [open, setOpen] = useState(false);
  const wrapperRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => {
      if (
        wrapperRef.current &&
        !wrapperRef.current.contains(e.target as Node)
      ) {
        setOpen(false);
      }
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setOpen(false);
    };
    document.addEventListener("mousedown", onDown);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("mousedown", onDown);
      document.removeEventListener("keydown", onKey);
    };
  }, [open]);

  return (
    <div ref={wrapperRef} className="relative inline-flex">
      <button
        onClick={() => setOpen((v) => !v)}
        aria-haspopup="menu"
        aria-expanded={open}
        className={`cursor-pointer inline-flex items-center ${SLOT_HEIGHT[variant]} gap-2 rounded-md border border-[var(--border-input)] bg-[var(--btn)] px-2 text-sm text-slate-300 hover:bg-[var(--btn-hover)] transition-colors`}
        title={
          name
            ? `Hugging Face에 ${name}(으)로 로그인됨`
            : "Hugging Face에 로그인됨"
        }
      >
        {avatar && (
          // eslint-disable-next-line @next/next/no-img-element
          <img
            src={avatar}
            alt=""
            width={22}
            height={22}
            className="rounded-full ring-1 ring-[var(--border-strong)]"
          />
        )}
        <span className="tabular max-w-[160px] truncate">
          {name ?? "로그인됨"}
        </span>
        <svg
          aria-hidden
          width="9"
          height="9"
          viewBox="0 0 8 8"
          className={`text-slate-500 transition-transform ${open ? "rotate-180" : ""}`}
        >
          <path d="M1 2.5l3 3 3-3" stroke="currentColor" fill="none" />
        </svg>
      </button>

      {open && (
        <div
          role="menu"
          className="absolute right-0 top-full mt-1.5 min-w-[160px] panel-raised p-1 z-[var(--z-popover)] text-sm animate-menu-pop"
        >
          <button
            role="menuitem"
            onClick={() => {
              setOpen(false);
              onSignOut();
            }}
            className="cursor-pointer flex min-h-8 w-full items-center px-2 rounded-md text-left text-slate-300 hover:bg-[var(--nav-hover)] hover:text-slate-100 transition-colors"
          >
            로그아웃
          </button>
        </div>
      )}
    </div>
  );
}
