"use client";

import { useState, type FormEvent } from "react";
import {
  LuArchive,
  LuArchiveRestore,
  LuCheck,
  LuCircleUserRound,
  LuPen,
  LuUserPlus,
} from "react-icons/lu";
import { useProfile } from "@/components/workbench/profile-context";
import { WorkbenchBand } from "@/components/workbench/workbench-band";
import { sortProfilesLikeServer } from "@/lib/profile-selection";
import { listProfiles, updateProfile, type Profile } from "@/lib/workbench-api";

export default function ProfilesPage() {
  const {
    profiles,
    currentProfile,
    loading,
    selectProfile,
    openProfileDialog,
    applyProfileChange,
  } = useProfile();
  // The card being renamed or asked about archiving (one at a time).
  const [editing, setEditing] = useState<{
    id: string;
    mode: "rename" | "archive";
  } | null>(null);
  // Archived users, read when 보관된 사용자 is opened (null: not read yet).
  const [archived, setArchived] = useState<Profile[] | null>(null);
  const [archiveError, setArchiveError] = useState<string | null>(null);
  const [restoringId, setRestoringId] = useState<string | null>(null);

  async function readArchived() {
    setArchiveError(null);
    try {
      const all = await listProfiles({ includeArchived: true });
      setArchived(
        sortProfilesLikeServer(all.filter((profile) => profile.archived_at)),
      );
    } catch (requestError) {
      setArchiveError(
        requestError instanceof Error
          ? requestError.message
          : "보관된 사용자를 불러오지 못했습니다.",
      );
    }
  }

  async function restore(profile: Profile) {
    setRestoringId(profile.id);
    setArchiveError(null);
    try {
      const restored = await updateProfile(profile.id, { archived: false });
      applyProfileChange(restored);
      setArchived(
        (items) => items?.filter((item) => item.id !== profile.id) ?? null,
      );
    } catch (requestError) {
      setArchiveError(
        requestError instanceof Error
          ? requestError.message
          : "사용자를 되살리지 못했습니다.",
      );
    } finally {
      setRestoringId(null);
    }
  }

  return (
    <div className="workbench-page">
      <WorkbenchBand
        line="로그인 계정이 아니라 작업 기록에 표시되는 팀원 이름입니다."
        next={
          <button
            type="button"
            className="workbench-button workbench-button--primary workbench-band__move"
            onClick={openProfileDialog}
          >
            <LuUserPlus aria-hidden /> 사용자 추가
          </button>
        }
      />

      <aside className="profile-explainer">
        <LuCircleUserRound aria-hidden />
        <div>
          <strong>비밀번호 없이 선택합니다</strong>
          <p>
            같은 연구실 네트워크에서 누가 Flag·Trim·Export를 했는지 구분하기
            위한 이름입니다. 보관한 사용자는 사용자 선택 창에서 빠지지만 그
            사용자의 작업과 기록은 지워지지 않고, 아래 「보관된 사용자」에서
            되살릴 수 있습니다.
          </p>
        </div>
      </aside>

      {loading ? (
        <div className="profile-grid" aria-label="사용자 불러오는 중">
          {[0, 1, 2].map((item) => (
            <div key={item} className="profile-card profile-card--skeleton" />
          ))}
        </div>
      ) : (
        <section className="profile-grid" aria-label="사용자 목록">
          {profiles.map((profile) => (
            <ProfileCard
              key={profile.id}
              profile={profile}
              current={currentProfile?.id === profile.id}
              mode={editing?.id === profile.id ? editing.mode : null}
              onMode={(mode) =>
                setEditing(mode ? { id: profile.id, mode } : null)
              }
              onSelect={() => selectProfile(profile)}
              onChanged={(changed) => {
                applyProfileChange(changed);
                setEditing(null);
                if (changed.archived_at)
                  setArchived((items) =>
                    items ? sortProfilesLikeServer([...items, changed]) : items,
                  );
              }}
            />
          ))}
        </section>
      )}

      <details
        className="profile-archive"
        onToggle={(event) => {
          if (event.currentTarget.open && archived === null)
            void readArchived();
        }}
      >
        <summary>
          보관된 사용자{archived ? ` ${archived.length}명` : ""}
        </summary>
        {archiveError ? (
          <p role="alert">
            {archiveError}{" "}
            <button type="button" onClick={() => void readArchived()}>
              다시 시도
            </button>
          </p>
        ) : archived === null ? (
          <p role="status">보관된 사용자를 불러오는 중…</p>
        ) : archived.length === 0 ? (
          <p>보관된 사용자가 없습니다.</p>
        ) : null}
        {archived && archived.length > 0 && (
          <ul>
            {archived.map((profile) => (
              <li key={profile.id}>
                <span>{profile.name}</span>
                <time dateTime={profile.archived_at ?? undefined}>
                  {profile.archived_at
                    ? `${formatDate(profile.archived_at)} 보관`
                    : ""}
                </time>
                <button
                  type="button"
                  onClick={() => void restore(profile)}
                  disabled={restoringId !== null}
                  aria-label={`${profile.name} 되살리기`}
                >
                  <LuArchiveRestore aria-hidden />
                  {restoringId === profile.id ? "되살리는 중…" : "되살리기"}
                </button>
              </li>
            ))}
          </ul>
        )}
      </details>
    </div>
  );
}

/**
 * One user: pressing the card picks the user; its pen renames it and its
 * box archives it after a question in the card.
 */
function ProfileCard({
  profile,
  current,
  mode,
  onMode,
  onSelect,
  onChanged,
}: {
  profile: Profile;
  current: boolean;
  mode: "rename" | "archive" | null;
  onMode: (mode: "rename" | "archive" | null) => void;
  onSelect: () => void;
  onChanged: (profile: Profile) => void;
}) {
  const [draft, setDraft] = useState(profile.name);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  function open(next: "rename" | "archive") {
    setDraft(profile.name);
    setError(null);
    onMode(next);
  }

  async function send(change: { name?: string; archived?: boolean }) {
    setSaving(true);
    setError(null);
    try {
      onChanged(await updateProfile(profile.id, change));
    } catch (requestError) {
      setError(
        requestError instanceof Error
          ? requestError.message
          : "사용자를 바꾸지 못했습니다.",
      );
    } finally {
      setSaving(false);
    }
  }

  function rename(event: FormEvent) {
    event.preventDefault();
    const name = draft.trim();
    if (!name) return;
    if (name === profile.name) {
      onMode(null);
      return;
    }
    void send({ name });
  }

  return (
    <div className={`profile-card ${current ? "profile-card--current" : ""}`}>
      <button type="button" className="profile-card__pick" onClick={onSelect}>
        <span className="profile-card__avatar">
          <LuCircleUserRound aria-hidden />
        </span>
        <span>
          <strong title={profile.name}>{profile.name}</strong>
          <small>
            {current ? "현재 사용자" : `${formatDate(profile.created_at)} 추가`}
          </small>
        </span>
        {current && <LuCheck className="profile-card__check" aria-hidden />}
      </button>
      {mode === null && (
        <span className="profile-card__tools">
          <button
            type="button"
            className="icon-button icon-button--quiet"
            aria-label={`${profile.name} 이름 바꾸기`}
            title="이름 바꾸기"
            onClick={() => open("rename")}
          >
            <LuPen aria-hidden />
          </button>
          <button
            type="button"
            className="icon-button icon-button--quiet"
            aria-label={`${profile.name} 보관`}
            title={
              current
                ? "지금 고른 사용자는 보관할 수 없습니다. 다른 사용자를 고른 뒤 보관하세요."
                : "보관: 사용자 선택 창에서 뺍니다. 작업과 기록은 지워지지 않습니다."
            }
            disabled={current}
            onClick={() => open("archive")}
          >
            <LuArchive aria-hidden />
          </button>
        </span>
      )}
      {mode === "rename" && (
        <form className="profile-card__edit" onSubmit={rename}>
          <label className="sr-only" htmlFor={`profile-name-${profile.id}`}>
            {profile.name}의 새 이름
          </label>
          <input
            id={`profile-name-${profile.id}`}
            className="workbench-input"
            value={draft}
            maxLength={80}
            autoComplete="off"
            autoFocus
            disabled={saving}
            onChange={(event) => {
              setDraft(event.target.value);
              setError(null);
            }}
            onKeyDown={(event) => {
              if (event.key === "Escape") {
                event.preventDefault();
                onMode(null);
              }
            }}
          />
          <div>
            <button
              type="submit"
              className="workbench-button workbench-button--primary"
              disabled={saving || !draft.trim()}
            >
              {saving ? "저장 중…" : "저장"}
            </button>
            <button
              type="button"
              className="workbench-button"
              disabled={saving}
              onClick={() => onMode(null)}
            >
              취소
            </button>
          </div>
          <small>
            작업 기록과 사용자 선택 창에 새 이름이 보입니다. 이 사용자의 작업은
            그대로입니다.
          </small>
          {error && <p role="alert">{error}</p>}
        </form>
      )}
      {mode === "archive" && (
        <div className="profile-card__edit" role="group">
          <p>
            <strong>{profile.name}</strong>을(를) 보관할까요? 사용자 선택 창에서
            빠지고, 작업과 기록은 그대로 남습니다. 이 사용자로 열려 있는 다른
            탭이나 다른 사람의 화면은 되살리기 전까지 저장할 수 없습니다. 아래
            「보관된 사용자」에서 되살릴 수 있습니다.
          </p>
          <div>
            <button
              type="button"
              className="workbench-button workbench-button--primary"
              disabled={saving}
              autoFocus
              onClick={() => void send({ archived: true })}
            >
              <LuArchive aria-hidden /> {saving ? "보관 중…" : "보관"}
            </button>
            <button
              type="button"
              className="workbench-button"
              disabled={saving}
              onClick={() => onMode(null)}
            >
              취소
            </button>
          </div>
          {error && <p role="alert">{error}</p>}
        </div>
      )}
    </div>
  );
}

function formatDate(value: string) {
  return new Intl.DateTimeFormat("ko-KR", {
    year: "numeric",
    month: "short",
    day: "numeric",
  }).format(new Date(value));
}
