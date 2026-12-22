"use client";

import { useEffect, useRef, useState, type FormEvent } from "react";
import { LuCloudUpload, LuHardDrive, LuLaptop, LuSend } from "react-icons/lu";
import { useProfile } from "@/components/workbench/profile-context";
import { useDatasetContext } from "@/components/workbench/dataset-context";
import { bandDatasetLine } from "@/lib/workbench-navigation";
import { WorkbenchBand } from "@/components/workbench/workbench-band";
import { DatasetPicker } from "@/components/workbench/dataset-picker";
import { DatasetValidationSummary } from "@/components/workbench/dataset-validation-summary";
import { Hint } from "@/components/workbench/hint";
import { DeliveryJobs } from "@/components/workbench/delivery-jobs";
import {
  deliveryAcceptedMessage,
  deliveryRequestError,
  RequestIntents,
} from "@/lib/delivery-jobs";
import {
  destinationFor,
  parentFolder,
  PC_DESTINATION_RULE,
  PC_HOST_RULE,
  PC_USERNAME_RULE,
  pcDestinationProblem,
  pcHostProblem,
  pcPortProblem,
  pcTargetLabel,
  pcUsernameProblem,
  readPcTargets,
  rememberPcTarget,
  samePcTarget,
  type PcTarget,
} from "@/lib/pc-targets";
import {
  HF_REPO_NAME_RULE,
  hfRepoNameProblem,
  OUTPUT_NAME_RULE,
  outputNameProblem,
  suggestedOutputName,
} from "@/lib/name-rules";
import {
  copyDatasetToPcWithKey,
  copyDatasetToPcWithPassword,
  exportDatasetToNas,
  getDeliveryCapabilities,
  uploadDatasetToHuggingFace,
  type Job,
} from "@/lib/workbench-api";

export default function DeliverPage() {
  const { currentProfile, openProfileDialog } = useProfile();
  const {
    datasetId,
    dataset: selected,
    loading: datasetLoading,
    error: datasetError,
  } = useDatasetContext();
  const canDeliver = Boolean(
    selected?.available && selected.readiness === "ready",
  );
  const [nasName, setNasName] = useState("");
  const [repoName, setRepoName] = useState("");
  const [visibility, setVisibility] = useState<"private" | "public">("private");
  const [auth, setAuth] = useState<"key" | "password">("key");
  const [host, setHost] = useState("");
  const [port, setPort] = useState(22);
  const [username, setUsername] = useState("");
  const [destination, setDestination] = useState("");
  const [password, setPassword] = useState("");
  // The answer to a request, shown beside the button that sent it.
  const [message, setMessage] = useState<{
    target: DeliveryTarget;
    text: string;
  } | null>(null);
  const [busy, setBusy] = useState(false);
  const busyRef = useRef(false);
  // One key per request until the server accepts it.
  const [intents] = useState(() => new RequestIntents());
  // Loads the delivery list again after an accepted request.
  const [accepted, setAccepted] = useState(0);
  // Read after mount: the server render has no storage.
  const [recentTargets, setRecentTargets] = useState<PcTarget[]>([]);
  useEffect(() => setRecentTargets(readPcTargets()), []);
  const currentProfileId = currentProfile?.id;
  const latestProfileId = useRef(currentProfileId);
  const latestDatasetId = useRef(datasetId);
  useEffect(() => {
    latestProfileId.current = currentProfileId;
    setMessage(null);
    setPassword("");
  }, [currentProfileId]);
  const [hfConfigured, setHfConfigured] = useState<boolean | null>(null);
  const [capabilitiesError, setCapabilitiesError] = useState(false);
  useEffect(() => {
    let active = true;
    void getDeliveryCapabilities()
      .then((value) => {
        if (active) setHfConfigured(value.hf_upload_configured);
      })
      .catch(() => {
        if (active) setCapabilitiesError(true);
      });
    return () => {
      active = false;
    };
  }, []);
  const selectedName = selected?.name;
  useEffect(() => {
    setPassword("");
    setMessage(null);
    latestDatasetId.current = datasetId;
  }, [datasetId]);

  useEffect(() => {
    if (!selectedName) return;
    // Filled with a name the server accepts: other characters become "_".
    const name = suggestedOutputName(selectedName);
    setNasName(name);
    setRepoName(name);
    // Same PC folder, new dataset name.
    setDestination((value) =>
      destinationFor(parentFolder(value), name || selectedName),
    );
  }, [selectedName]);
  const nasProblem = outputNameProblem(nasName);
  const repoProblem = hfRepoNameProblem(repoName);
  const pcProblems = {
    host: pcHostProblem(host),
    port: pcPortProblem(port),
    username: pcUsernameProblem(username),
    destination: pcDestinationProblem(destination),
  };
  const pcProblem = Object.values(pcProblems).some(Boolean);

  function profileId(): string | null {
    if (!currentProfile) {
      openProfileDialog();
      return null;
    }
    return currentProfile.id;
  }
  /**
   * Sends one delivery request. The same input (`signature`) reuses the key
   * of an attempt that got no answer, so a retry replays that request and a
   * second click never queues a second delivery.
   */
  async function run(
    target: DeliveryTarget,
    signature: readonly unknown[],
    action: (idempotencyKey: string) => Promise<Job>,
    success: string,
    onAccepted?: () => void,
  ) {
    if (busyRef.current || !canDeliver) return;
    busyRef.current = true;
    const submittedProfile = currentProfileId;
    const submittedDataset = datasetId;
    const key = intents.key(
      target,
      JSON.stringify([submittedProfile, submittedDataset, ...signature]),
    );
    setBusy(true);
    setMessage(null);
    try {
      const job = await action(key);
      intents.accepted(target);
      onAccepted?.();
      setAccepted((value) => value + 1);
      if (
        latestProfileId.current === submittedProfile &&
        latestDatasetId.current === submittedDataset
      )
        setMessage({ target, text: deliveryAcceptedMessage(job, success) });
    } catch (error) {
      if (
        latestProfileId.current === submittedProfile &&
        latestDatasetId.current === submittedDataset
      )
        setMessage({ target, text: deliveryRequestError(error) });
    } finally {
      busyRef.current = false;
      setBusy(false);
    }
  }
  async function nas(event: FormEvent) {
    event.preventDefault();
    if (nasProblem) return;
    const id = profileId();
    if (!id) return;
    const name = nasName.trim();
    await run(
      "nas",
      [selected?.fingerprint, name],
      (key) => exportDatasetToNas(datasetId, id, name, key),
      "NAS 전달 요청을 접수했습니다. 필요한 검사 후 자동으로 전달합니다.",
    );
  }
  async function hf(event: FormEvent) {
    event.preventDefault();
    if (hfConfigured !== true || repoProblem) return;
    const id = profileId();
    if (!id) return;
    const name = repoName.trim();
    await run(
      "hf",
      [selected?.fingerprint, name, visibility],
      (key) => uploadDatasetToHuggingFace(datasetId, id, name, visibility, key),
      "Hugging Face 업로드 요청을 접수했습니다. 필요한 검사 후 자동으로 업로드합니다.",
    );
  }
  async function pc(event: FormEvent) {
    event.preventDefault();
    if (pcProblem) return;
    const id = profileId();
    if (!id) return;
    // Sent as checked: spaces around a typed value are not part of it.
    const target = {
      host: host.trim(),
      port,
      username: username.trim(),
      destination: destination.trim(),
    };
    // Remembered once the server accepts it; never the password.
    const remember = () =>
      setRecentTargets(
        rememberPcTarget({
          host: host.trim(),
          port,
          username: username.trim(),
          parent: parentFolder(destination),
        }),
      );
    const signature = [
      selected?.fingerprint,
      auth,
      target.host,
      port,
      target.username,
      target.destination,
    ];
    if (auth === "key") {
      await run(
        "pc",
        signature,
        (key) => copyDatasetToPcWithKey(datasetId, id, target, key),
        "PC 전달 요청을 접수했습니다. 필요한 검사 후 자동으로 전송합니다.",
        remember,
      );
    } else {
      await run(
        "pc",
        signature,
        (key) =>
          copyDatasetToPcWithPassword(datasetId, id, target, password, key),
        "PC 전달 요청을 접수했습니다. 화면을 이동해도 검사와 전송이 이어집니다.",
        () => {
          // Kept after a refusal so a retry needs no retyping.
          setPassword("");
          remember();
        },
      );
    }
  }
  const currentTarget = {
    host: host.trim(),
    port,
    username: username.trim(),
    parent: parentFolder(destination),
  };
  const chosenTarget = recentTargets.findIndex((item) =>
    samePcTarget(item, currentTarget),
  );
  function chooseTarget(index: string) {
    const target = recentTargets[Number(index)];
    if (!index || !target) return;
    setHost(target.host);
    setPort(target.port);
    setUsername(target.username);
    // The same folder name as the default fill: allowed characters only.
    setDestination(
      selectedName
        ? destinationFor(
            target.parent,
            suggestedOutputName(selectedName) || selectedName,
          )
        : target.parent,
    );
  }

  return (
    <div className="workbench-page">
      <WorkbenchBand
        name={selected?.name}
        line={bandDatasetLine(selected, {
          datasetId,
          loading: datasetLoading,
          error: datasetError,
        })}
        wait={datasetId ? { datasetId } : null}
      />
      <div className="delivery-setup">
        <div className="delivery-dataset-picker">
          <DatasetPicker disabled={busy} />
        </div>
        {selected && <DatasetValidationSummary dataset={selected} compact />}
      </div>
      <section className="delivery-grid">
        <form className="delivery-card" onSubmit={nas}>
          <h2>
            <LuHardDrive aria-hidden /> NAS로 내보내기
          </h2>
          <label className="delivery-field">
            <span>출력 이름</span>
            <input
              value={nasName}
              onChange={(event) => setNasName(event.target.value)}
              required
              aria-invalid={Boolean(nasName && nasProblem)}
              aria-describedby="deliver-nas-rule"
            />
            <FieldRule
              id="deliver-nas-rule"
              problem={nasName ? nasProblem : null}
            >
              {OUTPUT_NAME_RULE}
            </FieldRule>
          </label>
          <div className="delivery-card__foot">
            <p className="workflow-summary">
              원본 {selected?.name ?? "선택 전"} → NAS exports /{" "}
              {nasName || "출력 이름 입력"}
            </p>
            <button
              className="workbench-button"
              disabled={busy || !canDeliver || Boolean(nasProblem)}
            >
              <LuSend aria-hidden /> 검사 후 NAS로 전달
            </button>
            <RequestAnswer message={message} target="nas" />
          </div>
        </form>
        <form className="delivery-card" onSubmit={hf}>
          <h2>
            <LuCloudUpload aria-hidden /> Hugging Face
          </h2>
          <p>rainbowrobotics 아래에 새 저장소를 만듭니다.</p>
          {hfConfigured === false && (
            <p role="status">
              서버에 Hugging Face 쓰기 토큰이 설정되지 않았습니다. 관리자 설정
              후 업로드할 수 있습니다.
            </p>
          )}
          {capabilitiesError && (
            <p role="status">
              업로드 설정을 확인하지 못했습니다. 새로고침 후 다시 확인하세요.
            </p>
          )}
          {hfConfigured === null && !capabilitiesError && (
            <p>업로드 설정 확인 중…</p>
          )}
          <label className="delivery-field">
            <span>저장소 이름</span>
            <input
              value={repoName}
              onChange={(event) => setRepoName(event.target.value)}
              required
              aria-invalid={Boolean(repoName && repoProblem)}
              aria-describedby="deliver-hf-rule"
            />
            <FieldRule
              id="deliver-hf-rule"
              problem={repoName ? repoProblem : null}
            >
              {HF_REPO_NAME_RULE}
            </FieldRule>
          </label>
          <label className="delivery-field">
            <span>공개 범위</span>
            <select
              value={visibility}
              onChange={(event) =>
                setVisibility(event.target.value as "private" | "public")
              }
            >
              <option value="private">비공개</option>
              <option value="public">공개</option>
            </select>
          </label>
          <div className="delivery-card__foot">
            <button
              className="workbench-button"
              disabled={
                busy ||
                !canDeliver ||
                hfConfigured !== true ||
                Boolean(repoProblem)
              }
            >
              <LuSend aria-hidden /> 검사 후 업로드
            </button>
            <RequestAnswer message={message} target="hf" />
          </div>
        </form>
        <form className="delivery-card delivery-card--wide" onSubmit={pc}>
          <h2>
            <LuLaptop aria-hidden /> 학습 PC{" "}
            <Hint label="비밀번호를 다루는 방식">
              비밀번호는 별도 메모리 저장소에 잠시 두고 처리·취소·만료 뒤
              지웁니다. 서버가 재시작되면 다시 요청해야 합니다.
            </Hint>
          </h2>
          <p>사내망 학습 PC(Ubuntu)에 SSH로 복사합니다.</p>
          {recentTargets.length > 0 && (
            <label className="delivery-field">
              <span>최근 대상</span>
              <select
                value={chosenTarget >= 0 ? String(chosenTarget) : ""}
                onChange={(event) => chooseTarget(event.target.value)}
                disabled={busy}
              >
                <option value="">직접 입력</option>
                {recentTargets.map((target, index) => (
                  <option key={pcTargetLabel(target)} value={String(index)}>
                    {pcTargetLabel(target)}
                  </option>
                ))}
              </select>
            </label>
          )}
          <div className="delivery-card__fields">
            <label className="delivery-field">
              <span>IP</span>
              <input
                value={host}
                onChange={(event) => setHost(event.target.value)}
                placeholder="192.168.0.51"
                required
                aria-invalid={Boolean(host && pcProblems.host)}
                aria-describedby="deliver-pc-host-rule"
              />
              <FieldRule
                id="deliver-pc-host-rule"
                problem={host ? pcProblems.host : null}
              >
                {PC_HOST_RULE}
              </FieldRule>
            </label>
            <label className="delivery-field">
              <span>포트</span>
              <input
                type="number"
                min={1}
                max={65535}
                value={port}
                onChange={(event) => setPort(Number(event.target.value))}
                required
                aria-invalid={Boolean(pcProblems.port)}
                aria-describedby="deliver-pc-port-rule"
              />
              <FieldRule id="deliver-pc-port-rule" problem={pcProblems.port}>
                SSH 포트(기본 22)
              </FieldRule>
            </label>
            <label className="delivery-field">
              <span>PC 계정</span>
              <input
                value={username}
                onChange={(event) => setUsername(event.target.value)}
                required
                aria-invalid={Boolean(username && pcProblems.username)}
                aria-describedby="deliver-pc-user-rule"
              />
              <FieldRule
                id="deliver-pc-user-rule"
                problem={username ? pcProblems.username : null}
              >
                {PC_USERNAME_RULE}
              </FieldRule>
            </label>
            <label className="delivery-field">
              <span>저장 위치</span>
              <input
                value={destination}
                onChange={(event) => setDestination(event.target.value)}
                required
                aria-invalid={Boolean(destination && pcProblems.destination)}
                aria-describedby="deliver-pc-destination-rule"
              />
              <FieldRule
                id="deliver-pc-destination-rule"
                problem={destination ? pcProblems.destination : null}
              >
                {PC_DESTINATION_RULE}
              </FieldRule>
            </label>
          </div>
          <div className="delivery-auth">
            <label>
              <input
                type="radio"
                checked={auth === "key"}
                onChange={() => {
                  setPassword("");
                  setAuth("key");
                }}
              />{" "}
              등록된 SSH key
            </label>
            <label>
              <input
                type="radio"
                checked={auth === "password"}
                onChange={() => setAuth("password")}
              />{" "}
              일회용 비밀번호
            </label>
          </div>
          {auth === "password" && (
            <label className="delivery-field delivery-password">
              <span>일회용 SSH 비밀번호</span>
              <input
                type="password"
                value={password}
                onChange={(event) => setPassword(event.target.value)}
                autoComplete="off"
                required
                aria-label="일회용 SSH 비밀번호"
                disabled={busy}
              />
            </label>
          )}
          <div className="delivery-card__foot">
            <p className="workflow-summary">
              원본 {selected?.name ?? "선택 전"} → {host || "PC 주소 입력"}:
              {destination || "저장 위치 입력"}
            </p>
            <button
              className="workbench-button"
              disabled={busy || !canDeliver || pcProblem}
            >
              <LuSend aria-hidden /> PC로 복사
            </button>
            <RequestAnswer message={message} target="pc" />
          </div>
        </form>
      </section>
      {busy && (
        <section
          className="generic-job-progress"
          aria-label="전달 요청 진행 상황"
        >
          <p role="status">전달 요청 접수 중</p>
          <div
            className="validation-progress"
            data-active="true"
            data-determinate="false"
          >
            <div
              className="validation-progress__track"
              role="progressbar"
              aria-label="전달 요청 처리 중"
            >
              <span />
            </div>
          </div>
        </section>
      )}
      {datasetId && (
        <DeliveryJobs
          datasetId={datasetId}
          currentProfileId={currentProfileId}
          refreshKey={accepted}
        />
      )}
    </div>
  );
}

type DeliveryTarget = "nas" | "hf" | "pc";

/** A card's live line: the answer to the request its button sent. */
function RequestAnswer({
  message,
  target,
}: {
  message: { target: DeliveryTarget; text: string } | null;
  target: DeliveryTarget;
}) {
  return (
    <p
      className="workbench-live-message delivery-card__answer"
      aria-live="polite"
    >
      {message?.target === target ? message.text : null}
    </p>
  );
}

/** The rule under a field, or what breaks it once something is typed. */
function FieldRule({
  id,
  problem,
  children,
}: {
  id: string;
  problem: string | null;
  children: React.ReactNode;
}) {
  return (
    <small
      id={id}
      className="field-rule"
      data-problem={problem ? "true" : undefined}
    >
      {problem ?? children}
    </small>
  );
}
