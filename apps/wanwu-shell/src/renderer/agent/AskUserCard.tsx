import { useEffect, useState, type ReactElement } from "react";

export interface AskUserQuestionItem {
  question: string;
  options: string[];
  isMultiSelect?: boolean;
}

export interface AskUserRequestPayload {
  id: number;
  sessionId?: string;
  questions: AskUserQuestionItem[];
}

export interface AskUserReplyPayload {
  cancelled?: boolean;
  answers: Array<{
    question: string;
    selected: string[];
    customText?: string;
  }>;
}

function isRecommended(option: string): boolean {
  return /^\s*[（(]\s*(?:推荐|Recommended)\s*[）)]/i.test(option);
}

function stripRecommendedPrefix(option: string): string {
  return option.replace(/^\s*[（(]\s*(?:推荐|Recommended)\s*[）)]\s*/i, "").trim();
}

export function AskUserCard(props: {
  request: AskUserRequestPayload;
  queueCount: number;
  onSubmit: (id: number, reply: AskUserReplyPayload) => void;
}): ReactElement {
  const [selectedMap, setSelectedMap] = useState<Record<number, string[]>>({});
  const [customMap, setCustomMap] = useState<Record<number, string>>({});

  useEffect(() => {
    const initial: Record<number, string[]> = {};
    props.request.questions.forEach((q, idx) => {
      const rec = q.options.find(isRecommended);
      if (rec) initial[idx] = [rec];
    });
    setSelectedMap(initial);
    setCustomMap({});
  }, [props.request.id, props.request.questions]);

  const toggleOption = (qIdx: number, opt: string, multi: boolean) => {
    setSelectedMap((prev) => {
      const cur = prev[qIdx] ?? [];
      if (!multi) {
        return { ...prev, [qIdx]: [opt] };
      }
      const next = cur.includes(opt) ? cur.filter((x) => x !== opt) : [...cur, opt];
      return { ...prev, [qIdx]: next };
    });
  };

  const canSubmit = props.request.questions.some(
    (_, idx) => (selectedMap[idx]?.length ?? 0) > 0 || Boolean(customMap[idx]?.trim()),
  );

  const handleSubmit = () => {
    const answers = props.request.questions.map((q, idx) => ({
      question: q.question,
      selected: selectedMap[idx] ?? [],
      ...(customMap[idx]?.trim() ? { customText: customMap[idx]!.trim() } : {}),
    }));
    props.onSubmit(props.request.id, { cancelled: false, answers });
  };

  return (
    <section className="ask-user-card" role="region" aria-label="Agent 提问确认">
      <div className="ask-user-head">
        <span className="ask-user-badge">❓ 需要你的确认</span>
        {props.queueCount > 1 ? (
          <span className="ask-user-queue">1/{props.queueCount}</span>
        ) : null}
      </div>
      <div className="ask-user-list">
        {props.request.questions.map((q, qIdx) => {
          const picked = selectedMap[qIdx] ?? [];
          return (
            <div key={`${props.request.id}-${qIdx}`} className="ask-user-q">
              <div className="ask-user-q-title">
                <span className="ask-user-q-num">{qIdx + 1}.</span>
                <span>{q.question}</span>
                {q.isMultiSelect ? <span className="ask-user-multi-tag">可多选</span> : null}
              </div>
              <div className="ask-user-options">
                {q.options.map((opt, oIdx) => {
                  const active = picked.includes(opt);
                  const rec = isRecommended(opt);
                  const label = rec ? stripRecommendedPrefix(opt) : opt;
                  return (
                    <button
                      key={`${qIdx}-${oIdx}`}
                      type="button"
                      className={`ask-user-opt${active ? " active" : ""}`}
                      aria-pressed={active}
                      onClick={() => toggleOption(qIdx, opt, Boolean(q.isMultiSelect))}
                    >
                      <span className="ask-user-opt-idx">{oIdx + 1}</span>
                      <span className="ask-user-opt-text">{label}</span>
                      {rec ? <span className="ask-user-rec-pill">推荐</span> : null}
                    </button>
                  );
                })}
              </div>
              <input
                type="text"
                className="ask-user-other"
                placeholder="其他补充说明（可选）…"
                value={customMap[qIdx] ?? ""}
                onChange={(e) =>
                  setCustomMap((prev) => ({ ...prev, [qIdx]: e.target.value }))
                }
                onKeyDown={(e) => {
                  if (e.key === "Enter" && canSubmit) {
                    e.preventDefault();
                    handleSubmit();
                  }
                }}
              />
            </div>
          );
        })}
      </div>
      <div className="ask-user-actions">
        <button
          type="button"
          className="btn"
          onClick={() =>
            props.onSubmit(props.request.id, { cancelled: true, answers: [] })
          }
        >
          跳过（按默认继续）
        </button>
        <button
          type="button"
          className="btn primary"
          disabled={!canSubmit}
          onClick={handleSubmit}
        >
          提交回答
        </button>
      </div>
    </section>
  );
}
