import type { PaperFillView, MarketView } from "../lib/sim";
import { IconShield, IconWarning } from "./Icons";

export interface TradingFlash {
  targetId: string;
  nonce: number;
  tone: "pending" | "filled" | "vetoed";
}

export interface RiskBadgeState {
  approved: boolean | null;
  reasons: string[];
  seq: number | null;
  signalId: string | null;
}

export interface TradingWorkspaceProps {
  market: MarketView | null;
  fills: PaperFillView[];
  risk: RiskBadgeState;
  orderSizeUsd: number;
  onHumanTrade: (side: "BUY" | "SELL") => void;
  interactive: boolean;
  flash?: TradingFlash | null;
}

function cx(...values: Array<string | false | null | undefined>): string {
  return values.filter(Boolean).join(" ");
}

function fmtPrice(value: number): string {
  return value.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
}

function fmtTime(ts: string): string {
  const date = new Date(ts);
  if (Number.isNaN(date.getTime())) return "--:--:--";
  return date.toLocaleTimeString("en-GB", { hour12: false, hour: "2-digit", minute: "2-digit", second: "2-digit" });
}

function Sparkline({ history, positive }: { history: number[]; positive: boolean }) {
  const width = 320;
  const height = 112;
  const padX = 6;
  const padY = 10;
  if (history.length === 0) {
    return (
      <div className="sv-chart-empty">
        <span>Awaiting real scanner ticks…</span>
      </div>
    );
  }
  const min = Math.min(...history);
  const max = Math.max(...history);
  const span = max - min || Math.max(1, max * 0.0001);
  const points = history.map((price, index) => {
    const x = history.length === 1 ? width / 2 : padX + (index / (history.length - 1)) * (width - padX * 2);
    const y = height - padY - ((price - min) / span) * (height - padY * 2);
    return { x, y };
  });
  const line = points.map((point, index) => `${index === 0 ? "M" : "L"}${point.x.toFixed(2)} ${point.y.toFixed(2)}`).join(" ");
  const first = points[0];
  const last = points[points.length - 1];
  const area =
    first && last ? `${line} L${last.x.toFixed(2)} ${height - padY} L${first.x.toFixed(2)} ${height - padY} Z` : "";
  const color = positive ? "#00e676" : "#ff3b5c";
  const gradientId = positive ? "sv-spark-up" : "sv-spark-down";
  return (
    <svg className="sv-sparkline" viewBox={`0 0 ${width} ${height}`} preserveAspectRatio="none" role="img" aria-label="Recent price ticks">
      <defs>
        <linearGradient id={gradientId} x1="0" y1="0" x2="0" y2="1">
          <stop offset="0%" stopColor={color} stopOpacity="0.28" />
          <stop offset="100%" stopColor={color} stopOpacity="0" />
        </linearGradient>
      </defs>
      {[0.2, 0.4, 0.6, 0.8].map((ratio) => (
        <line key={ratio} x1={padX} x2={width - padX} y1={height * ratio} y2={height * ratio} stroke="rgba(148,163,184,0.12)" strokeWidth="1" vectorEffect="non-scaling-stroke" />
      ))}
      {points.length > 1 ? <path d={area} fill={`url(#${gradientId})`} /> : null}
      {points.length > 1 ? (
        <path d={line} fill="none" stroke={color} strokeWidth="2" strokeLinejoin="round" strokeLinecap="round" vectorEffect="non-scaling-stroke" />
      ) : null}
      {last ? <circle cx={last.x} cy={last.y} r="3.4" fill={color} stroke="#05070b" strokeWidth="1.5" /> : null}
    </svg>
  );
}

export function TradingWorkspace({
  market,
  fills,
  risk,
  orderSizeUsd,
  onHumanTrade,
  interactive,
  flash,
}: TradingWorkspaceProps) {
  const positive = (market?.deltaPct ?? 0) >= 0;
  const isFlashing = (targetId: string) => flash?.targetId === targetId;
  const riskTone = risk.approved === true ? "pass" : risk.approved === false ? "veto" : "idle";
  const riskLabel = risk.approved === true ? "APPROVED" : risk.approved === false ? "VETOED" : "WAITING";

  return (
    <div className="sv-terminal" data-trading-workspace="true">
      <div className="sv-terminal-top">
        <div>
          <div className="sv-terminal-kicker">PAPER TERMINAL</div>
          <div className="sv-terminal-symbol">{market?.symbol ?? "BTCUSDT"} <span>· spot</span></div>
        </div>
        <div className={cx("sv-feed-pill", market?.simulated ? "sv-feed-pill--sim" : market ? "sv-feed-pill--live" : "sv-feed-pill--off")}>
          <span className="sv-feed-dot" />
          {market ? (market.simulated ? "SIM FEED" : market.feed.toUpperCase()) : "NO FEED"}
        </div>
      </div>

      <div
        className="sv-terminal-card sv-ticker"
        data-agent-target="price_ticker"
        data-agent-kind="display"
        data-agent-label="Price ticker"
      >
        <div className="sv-ticker-label">BTC / USDT · live price</div>
        <div className="sv-ticker-price">{market ? `$${fmtPrice(market.price)}` : "$ —"}</div>
        <div className={cx("sv-ticker-delta", positive ? "sv-up" : "sv-down")}>
          {market ? `${positive ? "▲" : "▼"} ${Math.abs(market.deltaPct).toFixed(3)}%` : "Waiting for ticks"}
          <span className="sv-ticker-delta-note">
            {market ? `${market.history.length} ticks · seq #${market.lastSeq}` : "No fabricated price"}
          </span>
        </div>
      </div>

      <div
        className="sv-terminal-card sv-chart-card"
        data-agent-target="mini_chart"
        data-agent-kind="display"
        data-agent-label="Mini chart"
      >
        <div className="sv-card-head">
          <span>Price action</span>
          <span className="sv-card-meta">{market ? `${market.history.length} samples` : "idle"}</span>
        </div>
        <Sparkline history={market?.history ?? []} positive={positive} />
        <div className="sv-chart-axis">
          <span>{market ? fmtPrice(Math.min(...market.history)) : "—"}</span>
          <span>{market ? fmtPrice(Math.max(...market.history)) : "—"}</span>
        </div>
      </div>

      <div className="sv-terminal-row">
        <div
          className="sv-terminal-card sv-order-size"
          data-agent-target="order_size_input"
          data-agent-kind="input"
          data-agent-label="Order size USD"
        >
          <div className="sv-card-label">Order size</div>
          <div className="sv-order-value">${orderSizeUsd.toFixed(2)}</div>
          <div className="sv-card-meta">USD per trade · preset</div>
        </div>
        <div
          className={cx("sv-terminal-card sv-risk-badge", `sv-risk-badge--${riskTone}`)}
          data-agent-target="risk_badge"
          data-agent-kind="display"
          data-agent-label="Risk gate"
        >
          <div className="sv-card-head">
            <span>Risk gate</span>
            <span className={cx("sv-risk-status", `sv-risk-status--${riskTone}`)}>
              {riskTone === "pass" ? <IconShield width={12} height={12} /> : riskTone === "veto" ? <IconWarning width={12} height={12} /> : null}
              {riskLabel}
            </span>
          </div>
          <div className="sv-risk-limits">
            <span>MAX $100</span>
            <span>COOLDOWN 1.2s</span>
            <span>DAILY LOSS $25</span>
            <span>OPEN ≤ 3</span>
          </div>
          {risk.reasons.length > 0 ? <div className="sv-risk-reasons">{risk.reasons.join(" · ")}</div> : null}
        </div>
      </div>

      <div className="sv-trade-buttons">
        <button
          type="button"
          className={cx(
            "sv-trade-btn sv-trade-btn--buy",
            isFlashing("btn_buy") && "sv-trade-btn--flash",
            isFlashing("btn_buy") && flash?.tone === "vetoed" && "sv-trade-btn--vetoed",
          )}
          data-agent-target="btn_buy"
          data-agent-kind="button"
          data-agent-label="Buy BTC"
          disabled={!interactive}
          onClick={() => onHumanTrade("BUY")}
        >
          <span className="sv-trade-btn-side">BUY</span>
          <span className="sv-trade-btn-sub">BTC · ${orderSizeUsd.toFixed(0)} paper</span>
        </button>
        <button
          type="button"
          className={cx(
            "sv-trade-btn sv-trade-btn--sell",
            isFlashing("btn_sell") && "sv-trade-btn--flash",
            isFlashing("btn_sell") && flash?.tone === "vetoed" && "sv-trade-btn--vetoed",
          )}
          data-agent-target="btn_sell"
          data-agent-kind="button"
          data-agent-label="Sell BTC"
          disabled={!interactive}
          onClick={() => onHumanTrade("SELL")}
        >
          <span className="sv-trade-btn-side">SELL</span>
          <span className="sv-trade-btn-sub">BTC · ${orderSizeUsd.toFixed(0)} paper</span>
        </button>
      </div>
      <p className="sv-terminal-hint">Human clicks send a real MANUAL_TRADE message; fills only appear after the executor holds the lock in DRY_RUN.</p>

      <div
        className="sv-terminal-card sv-positions"
        data-agent-target="positions_panel"
        data-agent-kind="other"
        data-agent-label="Paper fills"
      >
        <div className="sv-card-head">
          <span>Paper fills</span>
          <span className="sv-card-meta">{fills.length} {fills.length === 1 ? "fill" : "fills"}</span>
        </div>
        {fills.length === 0 ? (
          <div className="sv-positions-empty">No paper fills yet. A fill is logged with its triggering eventId and seq.</div>
        ) : (
          <div className="sv-positions-list">
            {[...fills].reverse().map((fill) => (
              <div key={fill.eventId} className="sv-fill-row" title={`eventId ${fill.eventId} · signal ${fill.signalId}`}>
                <span className={cx("sv-fill-side", fill.side === "BUY" ? "sv-fill-side--buy" : "sv-fill-side--sell")}>{fill.side}</span>
                <span className="sv-fill-main">
                  <span className="sv-fill-price">${fmtPrice(fill.price)}</span>
                  <span className="sv-fill-meta">${fill.sizeUsd.toFixed(2)} · {fmtTime(fill.ts)} · {fill.source}</span>
                </span>
                <span className="sv-fill-seq">#{fill.seq}<small>{fill.eventId.slice(0, 6)}</small></span>
              </div>
            ))}
          </div>
        )}
      </div>
    </div>
  );
}
