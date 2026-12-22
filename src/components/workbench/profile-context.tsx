"use client";

import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type FormEvent,
  type ReactNode,
} from "react";
import { LuUserRound, LuUsers, LuX } from "react-icons/lu";
import {
  createProfile as createProfileRequest,
  listProfiles,
  type Profile,
} from "@/lib/workbench-api";
import {
  PROFILE_STORAGE_KEY,
  profileChangeFromOtherTab,
  shouldAutoPromptForProfile,
  sortProfilesLikeServer,
  storedProfileId,
} from "@/lib/profile-selection";

type ProfileContextValue = {
  profiles: Profile[];
  currentProfile: Profile | null;
  loading: boolean;
  openProfileDialog: () => void;
  selectProfile: (profile: Profile) => void;
  refreshProfiles: () => Promise<void>;
  /**
   * A user renamed, archived or restored on the 사용자 screen: an archived one
   * leaves the list (and the pickers), the others take their place in it.
   */
  applyProfileChange: (profile: Profile) => void;
  /** The user another tab switched to while this tab works as someone else. */
  otherTabProfile: Profile | null;
  dismissOtherTabProfile: () => void;
};

const ProfileContext = createContext<ProfileContextValue | null>(null);

export function useProfile() {
  const value = useContext(ProfileContext);
  if (!value) throw new Error("useProfile must be used inside ProfileProvider");
  return value;
}

export function ProfileProvider({ children }: { children: ReactNode }) {
  const [profiles, setProfiles] = useState<Profile[]>([]);
  const [currentProfile, setCurrentProfile] = useState<Profile | null>(null);
  const [loading, setLoading] = useState(true);
  const [dialogOpen, setDialogOpen] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [otherTabProfile, setOtherTabProfile] = useState<Profile | null>(null);

  const refreshProfiles = useCallback(async () => {
    setLoading(true);
    setLoadError(null);
    try {
      const loaded = await listProfiles();
      setProfiles(loaded);
      const storedId = window.localStorage.getItem(PROFILE_STORAGE_KEY);
      const selected =
        loaded.find((profile) => profile.id === storedId) ?? null;
      setCurrentProfile(selected);
      if (shouldAutoPromptForProfile(Boolean(selected))) setDialogOpen(true);
    } catch (requestError) {
      setCurrentProfile(null);
      setLoadError(
        requestError instanceof Error
          ? requestError.message
          : "사용자 목록을 불러오지 못했습니다.",
      );
      setDialogOpen(true);
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void refreshProfiles();
  }, [refreshProfiles]);

  const applyProfileChange = useCallback((profile: Profile) => {
    setProfiles((items) => {
      const others = items.filter((item) => item.id !== profile.id);
      return profile.archived_at
        ? others
        : sortProfilesLikeServer([...others, profile]);
    });
    setCurrentProfile((current) =>
      current?.id !== profile.id
        ? current
        : profile.archived_at
          ? null
          : profile,
    );
  }, []);

  const selectProfile = useCallback((profile: Profile) => {
    window.localStorage.setItem(PROFILE_STORAGE_KEY, profile.id);
    setCurrentProfile(profile);
    setOtherTabProfile(null);
    setDialogOpen(false);
  }, []);

  // Another tab picked a user (the viewer and newly opened pages read it). A
  // tab without one follows; a tab working as someone else keeps its user, as
  // it may hold unsaved edits, and says so until the person decides.
  useEffect(() => {
    let active = true;
    const onStorage = (event: StorageEvent) => {
      if (event.key !== PROFILE_STORAGE_KEY && event.key !== null) return;
      const storedId = storedProfileId();
      const change = profileChangeFromOtherTab(
        currentProfile?.id ?? null,
        storedId,
      );
      if (change === "none") {
        setOtherTabProfile(null);
        return;
      }
      void (async () => {
        let profile = profiles.find((item) => item.id === storedId);
        if (!profile) {
          // A user created in the other tab.
          try {
            const loaded = await listProfiles();
            if (!active) return;
            setProfiles(loaded);
            profile = loaded.find((item) => item.id === storedId);
          } catch {
            return;
          }
        }
        if (!profile || !active) return;
        if (change === "adopt") setCurrentProfile(profile);
        else setOtherTabProfile(profile);
      })();
    };
    window.addEventListener("storage", onStorage);
    return () => {
      active = false;
      window.removeEventListener("storage", onStorage);
    };
  }, [currentProfile, profiles]);

  const value = useMemo(
    () => ({
      profiles,
      currentProfile,
      loading,
      openProfileDialog: () => setDialogOpen(true),
      selectProfile,
      refreshProfiles,
      applyProfileChange,
      otherTabProfile,
      dismissOtherTabProfile: () => setOtherTabProfile(null),
    }),
    [
      profiles,
      currentProfile,
      loading,
      selectProfile,
      refreshProfiles,
      applyProfileChange,
      otherTabProfile,
    ],
  );

  return (
    <ProfileContext.Provider value={value}>
      {children}
      <ProfileDialog
        open={dialogOpen}
        profiles={profiles}
        currentProfile={currentProfile}
        loadError={loadError}
        retrying={loading}
        onClose={() => setDialogOpen(false)}
        onRetry={refreshProfiles}
        onSelect={selectProfile}
        onCreated={(profile) => {
          setProfiles((items) => sortProfilesLikeServer([...items, profile]));
          selectProfile(profile);
        }}
      />
    </ProfileContext.Provider>
  );
}

/** Shown while another tab works as a different user than this one. */
export function OtherTabProfileNotice({
  current,
  other,
  onSwitch,
  onDismiss,
}: {
  current: string;
  other: string;
  onSwitch: () => void;
  onDismiss: () => void;
}) {
  return (
    <p className="system-notice">
      <LuUsers aria-hidden />
      <span>
        다른 탭에서 사용자를 <strong>{other}</strong>(으)로 바꿨습니다. 이
        화면은 계속 <strong>{current}</strong>(으)로 저장하지만, 뷰어로
        이동하거나 새로 여는 화면은 {other}(으)로 작업합니다. 분할 템플릿과 작업
        묶음은 사용자별로 저장됩니다.
      </span>
      <button type="button" className="workbench-button" onClick={onSwitch}>
        이 탭도 {other}(으)로 바꾸기
      </button>
      <button type="button" className="workbench-button" onClick={onDismiss}>
        {current}(으)로 계속
      </button>
    </p>
  );
}

function ProfileDialog({
  open,
  profiles,
  currentProfile,
  loadError,
  retrying,
  onClose,
  onRetry,
  onSelect,
  onCreated,
}: {
  open: boolean;
  profiles: Profile[];
  currentProfile: Profile | null;
  loadError: string | null;
  retrying: boolean;
  onClose: () => void;
  onRetry: () => Promise<void>;
  onSelect: (profile: Profile) => void;
  onCreated: (profile: Profile) => void;
}) {
  const dialogRef = useRef<HTMLDialogElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const [name, setName] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;
    if (open && !dialog.open) {
      // A refusal from an earlier opening is not shown again.
      setError(null);
      dialog.showModal();
      window.setTimeout(() => inputRef.current?.focus(), 0);
    } else if (!open && dialog.open) {
      dialog.close();
    }
  }, [open]);

  async function handleCreate(event: FormEvent) {
    event.preventDefault();
    const normalized = name.trim();
    if (!normalized) return;
    setSubmitting(true);
    setError(null);
    try {
      const profile = await createProfileRequest(normalized);
      setName("");
      onCreated(profile);
    } catch (requestError) {
      setError(
        requestError instanceof Error
          ? requestError.message
          : "사용자를 만들지 못했습니다.",
      );
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <dialog
      ref={dialogRef}
      className="profile-dialog"
      onCancel={onClose}
      onClose={onClose}
      aria-labelledby="profile-dialog-title"
    >
      <div className="flex items-start justify-between gap-6">
        <div>
          <h2 id="profile-dialog-title" className="text-xl font-semibold">
            누가 작업하나요?
          </h2>
          <p className="mt-2 max-w-md text-sm text-[var(--text-muted)]">
            작업 기록에 표시할 이름입니다. 비밀번호는 필요하지 않습니다.
            {!currentProfile &&
              " 지금 닫아도 작업을 시작할 때 다시 물어봅니다."}
          </p>
        </div>
        <button
          type="button"
          className="icon-button"
          onClick={onClose}
          aria-label="사용자 선택 닫기"
        >
          <LuX aria-hidden />
        </button>
      </div>

      {loadError && (
        <div className="profile-dialog__error mt-5" role="alert">
          <p>사용자 목록에 연결할 수 없습니다. {loadError}</p>
          <button
            type="button"
            className="workbench-button mt-3"
            onClick={() => void onRetry()}
            disabled={retrying}
          >
            {retrying ? "다시 연결 중…" : "다시 시도"}
          </button>
        </div>
      )}

      {profiles.length > 0 && (
        <div className="mt-7 grid gap-2 sm:grid-cols-2">
          {profiles.map((profile) => (
            <button
              type="button"
              key={profile.id}
              className={`profile-choice ${currentProfile?.id === profile.id ? "profile-choice--current" : ""}`}
              onClick={() => onSelect(profile)}
            >
              <span className="profile-choice__avatar">
                <LuUserRound aria-hidden />
              </span>
              <span className="min-w-0 truncate">{profile.name}</span>
            </button>
          ))}
        </div>
      )}

      <form
        onSubmit={handleCreate}
        className="mt-7 border-t border-[var(--border-card)] pt-6"
      >
        <label htmlFor="new-profile-name" className="text-sm font-medium">
          새 사용자 추가
        </label>
        <div className="mt-2 flex gap-2">
          <input
            ref={inputRef}
            id="new-profile-name"
            value={name}
            onChange={(event) => {
              setName(event.target.value);
              // The refusal was about the name sent; a changed name clears it.
              setError(null);
            }}
            className="workbench-input min-w-0 flex-1"
            placeholder="이름 입력"
            maxLength={80}
            autoComplete="off"
          />
          <button
            type="submit"
            className="workbench-button workbench-button--primary"
            disabled={submitting || !name.trim()}
          >
            {submitting ? "추가 중…" : "추가"}
          </button>
        </div>
        {error && (
          <p className="mt-2 text-sm text-red-300" role="alert">
            {error}
          </p>
        )}
      </form>
    </dialog>
  );
}
