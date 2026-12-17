import { useEffect } from "react";

export function ConfirmModal(props: {
  title: string;
  body: string;
  risk?: string;
  acceptLabel: string;
  rejectLabel: string;
  sessionLabel?: string;
  onAccept: () => void;
  onReject: () => void;
  onSession?: () => void;
}) {
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        props.onReject();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [props.onReject]);

  const riskClass =
    props.risk === "high" ? "high" : props.risk === "medium" ? "medium" : props.risk === "low" ? "low" : "";
  const riskText =
    props.risk === "high"
      ? "高风险"
      : props.risk === "medium"
        ? "中风险"
        : props.risk === "low"
          ? "低风险"
          : null;

  return (
    <div className="modal-backdrop" role="dialog" aria-modal="true">
      <div className={`modal${riskClass ? ` risk-${riskClass}` : ""}`}>
        <div className="modal-head">
          <h3>{props.title}</h3>
          {riskText ? <span className={`risk-badge ${riskClass}`}>{riskText}</span> : null}
        </div>
        <pre>{props.body}</pre>
        <div className="modal-actions">
          <button type="button" className="btn danger" onClick={props.onReject}>
            {props.rejectLabel} (Esc)
          </button>
          {props.sessionLabel && props.onSession ? (
            <button type="button" className="btn" onClick={props.onSession}>
              {props.sessionLabel}
            </button>
          ) : null}
          <button type="button" className="btn primary" onClick={props.onAccept}>
            {props.acceptLabel}
          </button>
        </div>
      </div>
    </div>
  );
}
