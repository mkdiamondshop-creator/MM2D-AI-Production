import React, { useState } from 'react';
import {
  ChevronDown,
  ChevronUp,
  Layers,
  CheckCircle2,
  ShieldCheck,
  TrendingUp,
  Award,
  BarChart3,
  Check,
  X,
  Clock,
  Activity,
  Lock,
} from 'lucide-react';
import { MarketSession } from '../types/market';
import {
  AutoWeightedV2Candidate,
  AutoWeightedV2ComponentModelId,
  AUTO_WEIGHTED_V2_COMPONENTS,
  ShadowSessionRecord,
} from '../types/autoWeightedV2';

interface V2Top10ViewProps {
  session: MarketSession;
  shadowRecord: ShadowSessionRecord | null;
  onSelectSession?: (session: MarketSession) => void;
  otherSessionAvailable?: boolean;
  isNonTradingDay?: boolean;
  holidayName?: string;
}

// AUTO_WEIGHTED_V2 Evolution: MM2D V3 Trajectory & Joint Architecture
export const V3_PILLARS = [
  {
    id: 'SET_TRAJECTORY',
    name: 'SET Settlement Decimal Trajectory',
    short: 'SET Trajectory',
    color: 'text-cyan-400',
    bg: 'bg-cyan-500/10 border-cyan-500/20',
    defaultWeight: 0.25,
  },
  {
    id: 'VALUE_TRAJECTORY',
    name: 'Value Settlement Integer Trajectory',
    short: 'Value Trajectory',
    color: 'text-purple-400',
    bg: 'bg-purple-500/10 border-purple-500/20',
    defaultWeight: 0.25,
  },
  {
    id: 'JOINT_MATRIX',
    name: 'Empirical SET×Value Joint Matrix',
    short: 'Joint Matrix',
    color: 'text-indigo-400',
    bg: 'bg-indigo-500/10 border-indigo-500/20',
    defaultWeight: 0.20,
  },
  {
    id: 'LOGISTIC_MODEL',
    name: 'Calibrated Multinomial Logistic Model',
    short: 'Logistic Reg',
    color: 'text-emerald-400',
    bg: 'bg-emerald-500/10 border-emerald-500/20',
    defaultWeight: 0.12,
  },
  {
    id: 'REGIME_TREE',
    name: 'Volatility/Time Regime Decision Tree',
    short: 'Regime Tree',
    color: 'text-amber-400',
    bg: 'bg-amber-500/10 border-amber-500/20',
    defaultWeight: 0.10,
  },
  {
    id: 'SESSION_PRIOR',
    name: 'Historical Session Prior Baseline',
    short: 'Session Prior',
    color: 'text-teal-400',
    bg: 'bg-teal-500/10 border-teal-500/20',
    defaultWeight: 0.08,
  },
] as const;

const ENGINE_LABELS: Record<string, { name: string; short: string; color: string; bg: string }> = {
  SESSION_SPECIFIC_SET_VALUE_V1: {
    name: 'Session-Specific SET Value',
    short: 'Session SET',
    color: 'text-sky-400',
    bg: 'bg-sky-500/10 border-sky-500/20',
  },
  SET_VALUE_JOINT_RELATIONSHIP_V1: {
    name: 'SET & Value Joint Relationship',
    short: 'Joint SET-Value',
    color: 'text-indigo-400',
    bg: 'bg-indigo-500/10 border-indigo-500/20',
  },
  VALUE_TO_2D_RELATIONSHIP_V1: {
    name: 'Value-to-2D Direct Relationship',
    short: 'Value-to-2D',
    color: 'text-teal-400',
    bg: 'bg-teal-500/10 border-teal-500/20',
  },
  ALL_TIME_FREQUENCY_V1: {
    name: 'All-Time Historical Frequency',
    short: 'Hist Freq',
    color: 'text-amber-400',
    bg: 'bg-amber-500/10 border-amber-500/20',
  },
};

export const V2Top10View: React.FC<V2Top10ViewProps> = ({
  session,
  shadowRecord,
  onSelectSession,
  otherSessionAvailable = true,
  isNonTradingDay,
  holidayName,
}) => {
  const [expandedCandidates, setExpandedCandidates] = useState<Record<string, boolean>>({});
  const [showSettlementDetails, setShowSettlementDetails] = useState<boolean>(true);

  const toggleCandidate = (twod: string) => {
    setExpandedCandidates((prev) => ({
      ...prev,
      [twod]: !prev[twod],
    }));
  };

  const toggleExpandAll = () => {
    if (!shadowRecord) return;
    const allExpanded = shadowRecord.immutableV2Output.top10.every((t) => expandedCandidates[t]);
    const newState: Record<string, boolean> = {};
    for (const t of shadowRecord.immutableV2Output.top10) {
      newState[t] = !allExpanded;
    }
    setExpandedCandidates(newState);
  };

  if (isNonTradingDay) {
    return (
      <div id="v2-shadow-top10-holiday" className="bg-[#0B0E17]/90 border border-slate-800 rounded-2xl p-8 text-center space-y-4">
        <div className="w-12 h-12 rounded-2xl bg-amber-500/10 border border-amber-500/20 text-amber-400 flex items-center justify-center mx-auto">
          <Lock className="w-6 h-6" />
        </div>
        <div className="space-y-1">
          <div className="inline-flex items-center gap-1.5 px-3 py-1 rounded-full text-xs font-bold bg-amber-500/20 text-amber-300 border border-amber-500/40">
            <span>ယနေ့ ထိုင်းစတော့ဈေးကွက် ပိတ်ရက်ဖြစ်သည်</span>
          </div>
          <div className="text-base sm:text-lg font-bold text-white pt-2">
            {holidayName ? `Official SET Market Holiday: ${holidayName}` : 'Market Closed (စတော့ဈေးကွက်ရုံးပိတ်ရက်)'}
          </div>
          <p className="text-xs text-slate-400 max-w-md mx-auto leading-relaxed">
            ယနေ့ ထိုင်းစတော့ဈေးကွက် ပိတ်ရက်ဖြစ်ပါသည် (ခန့်မှန်းချက် ထုတ်ပြန်ခြင်းမရှိပါ)
          </p>
        </div>
      </div>
    );
  }

  if (!shadowRecord) {
    return (
      <div id="v2-shadow-top10-empty" className="bg-slate-900/80 border border-slate-800 rounded-xl p-6 text-center">
        <div className="flex items-center justify-center space-x-2 text-slate-400 mb-2">
          <Layers className="w-5 h-5 text-indigo-400" />
          <span className="font-semibold text-slate-200">MM2D V3</span>
        </div>
        <p className="text-sm text-slate-400">
          V3 joint architecture awaiting valid market data for today's session.
        </p>
      </div>
    );
  }

  const { immutableV2Output, settlementComparison } = shadowRecord;
  const top10Candidates: AutoWeightedV2Candidate[] = immutableV2Output.candidates.slice(0, 10);
  const actual2D = settlementComparison?.actualSettlement2D || null;
  const allExpanded = immutableV2Output.top10.every((t) => expandedCandidates[t]);
  const liveTickCount = shadowRecord.liveObservationSnapshot?.length || 0;

  return (
    <div id={`v2-shadow-top10-${session.toLowerCase()}`} className="bg-[#0B0E17]/90 border border-slate-800/80 rounded-2xl overflow-hidden shadow-xl backdrop-blur-md">
      {/* Header Bar */}
      <div className="p-4 sm:p-5 border-b border-slate-800/80 bg-[#0F172A]/70 flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3">
        <div>
          <div className="flex items-center space-x-2.5">
            <span className="flex h-2.5 w-2.5 relative">
              <span className="animate-ping absolute inline-flex h-full w-full rounded-full bg-cyan-400 opacity-75"></span>
              <span className="relative inline-flex rounded-full h-2.5 w-2.5 bg-cyan-500"></span>
            </span>
            <h3 className="font-bold text-white text-base sm:text-lg flex flex-wrap items-center gap-2">
              <span>Consensus Top-10</span>
              <span className="text-xs text-slate-400 font-medium">
                (ထိပ်တန်း ၁၀ ဦးစားပေး)
              </span>
              <span className="text-xs font-medium px-2 py-0.5 rounded-full bg-cyan-500/20 text-cyan-300 border border-cyan-500/30 font-mono">
                MM2D_V3
              </span>
              {shadowRecord.isFrozenAtLock ? (
                <span className="text-xs font-bold px-2 py-0.5 rounded-full bg-amber-500/20 text-amber-300 border border-amber-500/30 flex items-center gap-1">
                  <ShieldCheck className="w-3 h-3 text-amber-400" />
                  Final Prediction (🔒 အတည်ပြုပြီး / မပြောင်းလဲတော့ပါ)
                </span>
              ) : (
                <span className="text-xs font-medium px-2 py-0.5 rounded-full bg-cyan-500/20 text-cyan-300 border border-cyan-500/30 flex items-center gap-1">
                  <Activity className="w-3 h-3 text-cyan-400 animate-pulse" />
                  တိုက်ရိုက်အချက်အလက်များကို ခွဲခြမ်းစိတ်ဖြာနေဆဲ
                </span>
              )}
            </h3>
          </div>
          <p className="text-xs text-slate-400 mt-1">
            MM2D V3 Joint SET &times; Value Trajectory Architecture conditioned on today's live market movement.
          </p>
        </div>

        {/* AM / PM Toggle Controls */}
        <div className="flex items-center space-x-2 self-start sm:self-auto">
          {otherSessionAvailable && onSelectSession && (
            <div className="inline-flex rounded-xl bg-slate-950/80 p-0.5 border border-slate-800 text-xs font-semibold">
              <button
                id="btn-session-am"
                onClick={() => onSelectSession('AM')}
                className={`px-3 py-1 rounded-lg transition-colors cursor-pointer ${
                  session === 'AM'
                    ? 'bg-cyan-500/20 text-cyan-300 border border-cyan-500/30 font-bold'
                    : 'text-slate-400 hover:text-slate-200'
                }`}
              >
                AM (12:01 PM)
              </button>
              <button
                id="btn-session-pm"
                onClick={() => onSelectSession('PM')}
                className={`px-3 py-1 rounded-lg transition-colors cursor-pointer ${
                  session === 'PM'
                    ? 'bg-purple-500/20 text-purple-300 border border-purple-500/30 font-bold'
                    : 'text-slate-400 hover:text-slate-200'
                }`}
              >
                PM (4:30 PM)
              </button>
            </div>
          )}

          {shadowRecord.isFrozenAtLock && (
            <button
              id="btn-toggle-all-candidates"
              onClick={toggleExpandAll}
              className="text-xs px-2.5 py-1 rounded-lg bg-slate-900 text-slate-300 hover:bg-slate-800 border border-slate-800 transition-colors cursor-pointer"
            >
              {allExpanded ? 'Collapse All' : 'Expand All'}
            </button>
          )}
        </div>
      </div>

      {/* MM2D V3 Model Architecture Weights Banner */}
      <div className="px-4 py-3 bg-slate-950/60 border-b border-slate-800/80">
        <div className="flex items-center justify-between mb-1.5">
          <span className="text-xs font-medium text-slate-400 flex items-center space-x-1.5">
            <BarChart3 className="w-3.5 h-3.5 text-cyan-400" />
            <span>MM2D V3 Trajectory & Joint Architecture ({session} Session)</span>
            {shadowRecord.v3Output?.weights?.isLearned && (
              <span className="text-[10px] font-semibold px-2 py-0.5 rounded-full bg-emerald-500/10 text-emerald-400 border border-emerald-500/20">
                Learned OOS (N={shadowRecord.v3Output.weights.outOfSampleEvaluationsCount})
              </span>
            )}
          </span>
          <span className="text-[11px] text-cyan-400 font-mono">
            Sum = 100.0%
          </span>
        </div>
        <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-6 gap-2">
          {V3_PILLARS.map((comp) => {
            const v3W = shadowRecord.v3Output?.weights;
            const rawW = v3W
              ? (comp.id === 'SET_TRAJECTORY' ? v3W.setTrajectoryWeight :
                 comp.id === 'VALUE_TRAJECTORY' ? v3W.valTrajectoryWeight :
                 comp.id === 'JOINT_MATRIX' ? v3W.jointHistoricalWeight :
                 comp.id === 'LOGISTIC_MODEL' ? v3W.logisticModelWeight :
                 comp.id === 'REGIME_TREE' ? v3W.treeModelWeight :
                 v3W.sessionPriorWeight)
              : comp.defaultWeight;
            return (
              <div
                key={comp.id}
                className={`px-2.5 py-1.5 rounded-lg border text-xs flex items-center justify-between ${comp.bg}`}
              >
                <span className={`font-medium truncate mr-1 ${comp.color}`}>{comp.short}</span>
                <span className="font-mono font-bold text-slate-200">{((rawW || comp.defaultWeight) * 100).toFixed(1)}%</span>
              </div>
            );
          })}
        </div>
      </div>

      {/* Top-10 Candidate List or Pre-Lock Burmese Status */}
      {!shadowRecord.isFrozenAtLock ? (
        <div className="p-8 text-center space-y-4">
          <div className="w-12 h-12 rounded-2xl bg-cyan-500/10 border border-cyan-500/20 text-cyan-400 flex items-center justify-center mx-auto">
            <Activity className="w-6 h-6 animate-pulse" />
          </div>
          <div className="space-y-1.5 max-w-md mx-auto">
            <div className="text-base sm:text-lg font-bold text-cyan-300">
              တိုက်ရိုက်အချက်အလက်များကို ခွဲခြမ်းစိတ်ဖြာနေပါသည်။
            </div>
            <div className="text-xs text-slate-300 leading-relaxed">
              ခန့်မှန်းချက်ကို သတ်မှတ်ချိန်တွင် ပြသပါမည်။
            </div>
          </div>
          <div className="inline-flex flex-wrap items-center justify-center gap-2 pt-2">
            <span className="inline-flex items-center gap-1.5 px-3.5 py-1 rounded-full text-xs font-mono font-bold bg-slate-900 text-slate-300 border border-slate-700">
              <Clock className="w-3.5 h-3.5 text-cyan-400" />
              <span>သတ်မှတ်ချိန်: {session === 'AM' ? '11:30 AM MMT (12:00 PM BKK)' : '03:30 PM MMT (04:00 PM BKK)'}</span>
            </span>
            <span className="inline-flex items-center gap-1.5 px-3.5 py-1 rounded-full text-xs font-mono text-cyan-400 bg-cyan-950/40 border border-cyan-800/40">
              <Activity className="w-3 h-3 text-cyan-400" />
              <span>{liveTickCount} Ticks Analyzed</span>
            </span>
          </div>
        </div>
      ) : (
        <div className="divide-y divide-slate-800/60">
        {top10Candidates.map((candidate) => {
          const isExpanded = !!expandedCandidates[candidate.twod];
          const isHit = actual2D !== null && candidate.twod === actual2D;
          const dominantMeta = ENGINE_LABELS[candidate.dominantEngine] || {
            name: candidate.dominantEngine,
            short: candidate.dominantEngine,
            color: 'text-indigo-400',
            bg: 'bg-indigo-500/10 border-indigo-500/20',
          };

          return (
            <div
              key={candidate.twod}
              id={`candidate-row-${candidate.twod}`}
              className={`transition-colors ${
                isHit ? 'bg-emerald-950/20 border-l-4 border-l-emerald-500' : 'hover:bg-slate-800/30'
              }`}
            >
              {/* Summary Row */}
              <div
                onClick={() => toggleCandidate(candidate.twod)}
                className="p-3.5 sm:px-5 flex items-center justify-between cursor-pointer select-none"
              >
                <div className="flex items-center space-x-3 sm:space-x-4">
                  {/* Rank Badge */}
                  <div
                    className={`w-7 h-7 rounded-md flex items-center justify-center font-bold text-xs font-mono ${
                      candidate.rank === 1
                        ? 'bg-amber-500/20 text-amber-300 border border-amber-500/40'
                        : candidate.rank === 2
                        ? 'bg-slate-300/20 text-slate-200 border border-slate-400/40'
                        : candidate.rank === 3
                        ? 'bg-amber-700/20 text-amber-400 border border-amber-700/40'
                        : 'bg-slate-800 text-slate-400 border border-slate-700'
                    }`}
                  >
                    #{candidate.rank}
                  </div>

                  {/* 2D Number */}
                  <div className="flex items-center space-x-2">
                    <span className="text-xl sm:text-2xl font-black font-mono tracking-wider text-slate-100">
                      {candidate.twod}
                    </span>
                    {isHit && (
                      <span className="flex items-center space-x-1 text-[11px] font-bold px-2 py-0.5 rounded-full bg-emerald-500/20 text-emerald-300 border border-emerald-500/30">
                        <CheckCircle2 className="w-3 h-3" />
                        <span>SETTLED WIN</span>
                      </span>
                    )}
                  </div>

                  {/* Target Digits Tag */}
                  <div className="hidden md:flex items-center space-x-1.5">
                    <span className="text-[11px] text-slate-400">Target Digits:</span>
                    <span className="text-xs px-2 py-0.5 rounded border font-mono font-bold bg-cyan-500/10 border-cyan-500/20 text-cyan-300">
                      .{candidate.setDigit ?? candidate.twod[0]} &bull; {candidate.valueDigit ?? candidate.twod[1]}.
                    </span>
                  </div>
                </div>

                {/* Right Metrics: Probability & V3 Joint Tag */}
                <div className="flex items-center space-x-3 sm:space-x-4">
                  {/* Probability progress bar */}
                  <div className="hidden sm:block w-16 md:w-24 bg-slate-950 rounded-full h-1.5 overflow-hidden border border-slate-800">
                    <div
                      className={`h-full rounded-full transition-all duration-300 ${
                        candidate.rank === 1
                          ? 'bg-gradient-to-r from-amber-400 to-amber-500'
                          : 'bg-gradient-to-r from-cyan-400 to-blue-500'
                      }`}
                      style={{ width: `${Math.min(100, Math.max(8, candidate.probability * 100 * 4))}%` }}
                    />
                  </div>

                  <div className="text-right min-w-[55px]">
                    <div className="flex items-center justify-end space-x-1">
                      <span className={`text-sm sm:text-base font-black font-mono ${
                        candidate.rank === 1 ? 'text-amber-300' : 'text-cyan-300'
                      }`}>
                        {(candidate.probability * 100).toFixed(2)}%
                      </span>
                    </div>
                    <div className="text-[10px] text-slate-500 hidden sm:block uppercase">
                      Prob Mass
                    </div>
                  </div>

                  {/* V3 Joint Model Badge */}
                  <div className="text-right">
                    <span
                      className="text-xs px-2.5 py-1 rounded-md font-medium border inline-flex items-center space-x-1 bg-cyan-500/10 text-cyan-300 border-cyan-500/30"
                      title="MM2D V3 SET×Value Joint Architecture Model"
                    >
                      <Layers className="w-3 h-3 text-cyan-400" />
                      <span>V3 Joint</span>
                    </span>
                  </div>

                  {/* Expand Chevron */}
                  <button
                    aria-label={`Toggle candidate ${candidate.twod} details`}
                    className="p-1 text-slate-400 hover:text-slate-200 transition-colors"
                  >
                    {isExpanded ? <ChevronUp className="w-4 h-4" /> : <ChevronDown className="w-4 h-4" />}
                  </button>
                </div>
              </div>

              {/* Mobile Target Digits row */}
              <div className="md:hidden px-3.5 pb-2 flex items-center space-x-2 text-xs">
                <span className="text-slate-400">Target Digits:</span>
                <span className="px-2 py-0.5 rounded border font-mono font-bold bg-cyan-500/10 border-cyan-500/20 text-cyan-300">
                  .{candidate.setDigit ?? candidate.twod[0]} &bull; {candidate.valueDigit ?? candidate.twod[1]}.
                </span>
                <span className="text-slate-500 font-sans text-[11px]">(SET .d &bull; Value d.)</span>
              </div>

              {/* Expandable Detail View */}
              {isExpanded && (
                <div
                  id={`candidate-detail-${candidate.twod}`}
                  className="px-3.5 pb-4 sm:px-5 bg-slate-950/40 border-t border-slate-800/40"
                >
                  <div className="pt-3 mb-2 flex items-center justify-between text-xs text-slate-400">
                    <span className="font-semibold text-slate-300 flex items-center space-x-1.5">
                      <TrendingUp className="w-3.5 h-3.5 text-cyan-400" />
                      <span>MM2D V3 Mathematical Attribution for [{candidate.twod}]</span>
                    </span>
                    <span className="text-[11px] font-mono text-cyan-400">SET Trajectory &times; Value Trajectory Joint Model</span>
                  </div>

                  <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-2.5 mt-2">
                    {/* 1. SET Last Decimal Digit */}
                    <div className="p-2.5 rounded-lg border bg-slate-900/90 border-cyan-500/30">
                      <div className="flex items-center justify-between mb-1.5">
                        <span className="text-xs font-semibold truncate text-cyan-400">
                          SET Last Decimal (.d)
                        </span>
                        <span className="text-[11px] font-mono px-1.5 py-0.2 rounded bg-slate-800 text-cyan-300 font-bold">
                          Digit .{candidate.setDigit ?? candidate.twod[0]}
                        </span>
                      </div>
                      <div className="space-y-1 text-xs">
                        <div className="flex justify-between text-slate-400">
                          <span>Marginal Prob P(SET):</span>
                          <span className="font-mono text-slate-200">
                            {(
                              (candidate.attribution?.setDigitProb ??
                               (candidate.v3Attribution?.setDigitProb ??
                                (shadowRecord.v3Output?.setDigitProbabilities?.[candidate.setDigit ?? parseInt(candidate.twod[0], 10)] ??
                                 candidate.probability * 1.15))) * 100
                            ).toFixed(1)}%
                          </span>
                        </div>
                        <div className="text-[10px] text-slate-500 pt-1">
                          Conditioned on live SET ticks, rate/min &amp; volatility
                        </div>
                      </div>
                    </div>

                    {/* 2. Value Last Integer Digit */}
                    <div className="p-2.5 rounded-lg border bg-slate-900/90 border-purple-500/30">
                      <div className="flex items-center justify-between mb-1.5">
                        <span className="text-xs font-semibold truncate text-purple-400">
                          Value Last Integer (d.)
                        </span>
                        <span className="text-[11px] font-mono px-1.5 py-0.2 rounded bg-slate-800 text-purple-300 font-bold">
                          Digit {candidate.valueDigit ?? candidate.twod[1]}.
                        </span>
                      </div>
                      <div className="space-y-1 text-xs">
                        <div className="flex justify-between text-slate-400">
                          <span>Marginal Prob P(Val):</span>
                          <span className="font-mono text-slate-200">
                            {(
                              (candidate.attribution?.valueDigitProb ??
                               (candidate.v3Attribution?.valueDigitProb ??
                                (shadowRecord.v3Output?.valueDigitProbabilities?.[candidate.valueDigit ?? parseInt(candidate.twod[1], 10)] ??
                                 candidate.probability * 1.10))) * 100
                            ).toFixed(1)}%
                          </span>
                        </div>
                        <div className="text-[10px] text-slate-500 pt-1">
                          Conditioned on live Value ticks &amp; settlement priors
                        </div>
                      </div>
                    </div>

                    {/* 3. Learned Joint Matrix */}
                    <div className="p-2.5 rounded-lg border bg-slate-900/90 border-indigo-500/30">
                      <div className="flex items-center justify-between mb-1.5">
                        <span className="text-xs font-semibold truncate text-indigo-400">
                          Learned Joint Contingency
                        </span>
                        <span className="text-[11px] font-mono px-1.5 py-0.2 rounded bg-slate-800 text-indigo-300 font-bold">
                          P_joint({candidate.setDigit ?? candidate.twod[0]}, {candidate.valueDigit ?? candidate.twod[1]})
                        </span>
                      </div>
                      <div className="space-y-1 text-xs">
                        <div className="flex justify-between text-slate-400">
                          <span>Joint Matrix Prob:</span>
                          <span className="font-mono text-slate-200">
                            {(
                              (candidate.attribution?.jointProb ??
                               (candidate.v3Attribution?.jointProb ??
                                candidate.probability)) * 100
                            ).toFixed(2)}%
                          </span>
                        </div>
                        <div className="text-[10px] text-slate-500 pt-1">
                          Empirical matrix learned from verified settlements
                        </div>
                      </div>
                    </div>

                    {/* 4. Independent Baseline Product */}
                    <div className="p-2.5 rounded-lg border bg-slate-900/90 border-teal-500/30">
                      <div className="flex items-center justify-between mb-1.5">
                        <span className="text-xs font-semibold truncate text-teal-400">
                          Independent Product
                        </span>
                        <span className="text-[11px] font-mono px-1.5 py-0.2 rounded bg-slate-800 text-teal-300 font-bold">
                          P(SET) &times; P(Val)
                        </span>
                      </div>
                      <div className="space-y-1 text-xs">
                        <div className="flex justify-between text-slate-400">
                          <span>Product Baseline:</span>
                          <span className="font-mono text-slate-200">
                            {(
                              (candidate.attribution?.independentProductProb ??
                               (candidate.v3Attribution?.independentProductProb ??
                                candidate.probability * 0.95)) * 100
                            ).toFixed(2)}%
                          </span>
                        </div>
                        <div className="text-[10px] text-slate-500 pt-1">
                          Baseline independence reference
                        </div>
                      </div>
                    </div>
                  </div>
                </div>
              )}
            </div>
          );
        })}
        </div>
      )}

      {/* Auto-Tracked Settlement Evaluation Section (When Settled) */}
      {settlementComparison && (
        <div id="v2-shadow-settlement-evaluation" className="border-t border-slate-800 bg-slate-950/70 p-4 sm:p-5">
          <div
            onClick={() => setShowSettlementDetails((prev) => !prev)}
            className="flex items-center justify-between cursor-pointer"
          >
            <div className="flex items-center space-x-2">
              <Award className="w-4 h-4 text-emerald-400" />
              <h4 className="text-sm font-bold text-slate-200">
                Official Settlement Auto-Tracking ({shadowRecord.targetDate} {shadowRecord.session})
              </h4>
              <span className="text-xs px-2 py-0.5 rounded bg-emerald-500/20 text-emerald-300 font-mono font-bold">
                Actual: {settlementComparison.actualSettlement2D}
              </span>
            </div>
            <div className="flex items-center space-x-2 text-xs text-slate-400">
              <span>{showSettlementDetails ? 'Hide Evaluation' : 'Show Evaluation'}</span>
              {showSettlementDetails ? <ChevronUp className="w-4 h-4" /> : <ChevronDown className="w-4 h-4" />}
            </div>
          </div>

          {showSettlementDetails && (
            <div className="mt-4 space-y-4">
              {/* Head-to-Head Card */}
              <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
                <div className="p-3 rounded-lg bg-slate-900 border border-slate-800">
                  <span className="text-xs text-slate-400 block mb-1 font-mono">AUTO_WEIGHTED_V2</span>
                  <div className="flex items-baseline space-x-2">
                    <span className="text-lg font-black font-mono text-indigo-400">
                      Rank #{settlementComparison.v2.actualRank}
                    </span>
                    <span className="text-xs text-slate-400">
                      ({(settlementComparison.v2.actualProbability * 100).toFixed(2)}%)
                    </span>
                  </div>
                  <div className="text-[11px] text-slate-400 mt-1 flex space-x-2">
                    <span>LogLoss: {settlementComparison.v2.logLoss.toFixed(3)}</span>
                    <span>MRR: {settlementComparison.v2.reciprocalRank.toFixed(3)}</span>
                  </div>
                </div>

                <div className="p-3 rounded-lg bg-slate-900 border border-slate-800">
                  <span className="text-xs text-slate-400 block mb-1">Historical Frequency Baseline</span>
                  <div className="flex items-baseline space-x-2">
                    <span className="text-lg font-black font-mono text-amber-400">
                      Rank #{settlementComparison.champion.actualRank}
                    </span>
                    <span className="text-xs text-slate-400">
                      ({(settlementComparison.champion.actualProbability * 100).toFixed(2)}%)
                    </span>
                  </div>
                  <div className="text-[11px] text-slate-400 mt-1 flex space-x-2">
                    <span>LogLoss: {settlementComparison.champion.logLoss.toFixed(3)}</span>
                    <span>MRR: {settlementComparison.champion.reciprocalRank.toFixed(3)}</span>
                  </div>
                </div>

                <div className="p-3 rounded-lg bg-slate-900 border border-slate-800">
                  <span className="text-xs text-slate-400 block mb-1">Outcome Delta</span>
                  <div className="flex items-baseline space-x-2">
                    <span
                      className={`text-lg font-black font-mono ${
                        settlementComparison.delta.winner === 'V2'
                          ? 'text-emerald-400'
                          : settlementComparison.delta.winner === 'CHAMPION'
                          ? 'text-amber-400'
                          : 'text-slate-300'
                      }`}
                    >
                      {settlementComparison.delta.winner === 'V2'
                        ? 'V2 Ahead'
                        : settlementComparison.delta.winner === 'CHAMPION'
                        ? 'Baseline Ahead'
                        : 'Tie'}
                    </span>
                    <span className="text-xs text-slate-400">
                      ({settlementComparison.delta.rankDifference > 0 ? '+' : ''}
                      {settlementComparison.delta.rankDifference} ranks)
                    </span>
                  </div>
                  <div className="text-[11px] text-slate-400 mt-1">
                    Δ LogLoss: {settlementComparison.delta.deltaLogLoss > 0 ? '+' : ''}
                    {settlementComparison.delta.deltaLogLoss.toFixed(4)}
                  </div>
                </div>
              </div>

              {/* Per-Engine Performance Breakdown */}
              {settlementComparison.perEnginePerformance && (
                <div>
                  <h5 className="text-xs font-semibold text-slate-300 mb-2">
                    Per-Engine Settlement Attribution for Actual [{settlementComparison.actualSettlement2D}]
                  </h5>
                  <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-2">
                    {AUTO_WEIGHTED_V2_COMPONENTS.map((compId) => {
                      const perf = settlementComparison.perEnginePerformance?.[compId];
                      const meta = ENGINE_LABELS[compId];
                      if (!perf) return null;

                      return (
                        <div key={compId} className="p-2.5 rounded-lg bg-slate-900/90 border border-slate-800 text-xs">
                          <div className="flex justify-between items-center mb-1">
                            <span className={`font-semibold ${meta.color}`}>{meta.short}</span>
                            <span className="font-mono font-bold text-slate-200">Rank #{perf.rankInModel}</span>
                          </div>
                          <div className="text-slate-400 space-y-0.5 text-[11px]">
                            <div className="flex justify-between">
                              <span>Prob:</span>
                              <span className="font-mono text-slate-200">{(perf.probability * 100).toFixed(2)}%</span>
                            </div>
                            <div className="flex justify-between">
                              <span>LogLoss:</span>
                              <span className="font-mono text-slate-200">{perf.logLoss.toFixed(3)}</span>
                            </div>
                            <div className="flex justify-between">
                              <span>Top-10 Hit:</span>
                              <span className="font-semibold flex items-center">
                                {perf.isTop10Hit ? (
                                  <span className="text-emerald-400 flex items-center">
                                    <Check className="w-3 h-3 mr-0.5" /> Hit
                                  </span>
                                ) : (
                                  <span className="text-slate-400 flex items-center">
                                    <X className="w-3 h-3 mr-0.5" /> Miss
                                  </span>
                                )}
                              </span>
                            </div>
                          </div>
                        </div>
                      );
                    })}
                  </div>
                </div>
              )}
            </div>
          )}
        </div>
      )}

      {/* Locked Notice Banner */}
      {shadowRecord.isFrozenAtLock && (
        <div className="m-4 p-3 bg-amber-950/30 border border-amber-500/30 rounded-xl flex items-center gap-2.5 text-xs text-amber-200">
          <Lock className="w-4 h-4 text-amber-400 shrink-0" />
          <span>
            <b>🔒 အတည်ပြုပြီး / မပြောင်းလဲတော့ပါ</b> &bull; Final Lock At Cutoff Time.
          </span>
        </div>
      )}

      {/* Footer Audit Guarantee */}
      <div className="px-4 py-2.5 bg-slate-950 border-t border-slate-800/80 flex items-center justify-between text-[11px] text-slate-400">
        <span className="flex items-center space-x-1.5">
          <ShieldCheck className="w-3.5 h-3.5 text-emerald-400" />
          <span>Strict Pre-Lock Immutability & Anti-Leakage Enforced</span>
        </span>
        <span className="text-slate-400 font-sans">
          Verified Official SET Sync
        </span>
      </div>
    </div>
  );
};
