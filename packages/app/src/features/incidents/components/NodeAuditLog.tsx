import React from 'react';
import { useApp } from '../../../context/AppContext';
import { Database, Layers, Terminal, Search, BookOpen, ShieldCheck, CheckCircle2 } from 'lucide-react';

export const NodeAuditLog: React.FC = () => {
    const { activeNode, selectedIncident } = useApp();

    if (!activeNode) return null;

    return (
        <div className="space-y-3 text-xs font-mono">
            {/* Load Node */}
            {activeNode === 'load' && (
                <div className="space-y-2.5">
                    <div className="p-3 bg-surface-container-lowest border border-surface-container-high/60 rounded-xl space-y-2">
                        <div className="flex items-center gap-2 text-primary text-[11px] font-bold">
                            <Database className="w-3.5 h-3.5" />
                            <span>Alertmanager Ingested Anomalies</span>
                        </div>
                        {selectedIncident?.anomalies && selectedIncident.anomalies.length > 0 ? (
                            <div className="space-y-1.5 max-h-40 overflow-y-auto pr-1">
                                {selectedIncident.anomalies.map((anom: any, idx: number) => (
                                    <div key={idx} className="bg-surface-container-low/60 p-2 rounded-lg border border-surface-container-high/40 text-[10px] flex items-center justify-between">
                                        <div>
                                            <span className="text-amber-500 font-bold">{anom.metric_name}</span> on{' '}
                                            <span className="text-on-surface font-semibold">{anom.service_name}</span>
                                        </div>
                                        <span className={`text-[9px] px-1.5 py-0.5 rounded font-bold ${
                                            anom.severity === 'CRITICAL' ? 'bg-status-critical/20 text-status-critical' : 'bg-status-warning/20 text-status-warning'
                                        }`}>
                                            {anom.severity}
                                        </span>
                                    </div>
                                ))}
                            </div>
                        ) : (
                            <div className="text-[11px] text-secondary">
                                Aggregated {selectedIncident?.alertsCount || 0} firing alert anomalies into debouncing settle buffer.
                            </div>
                        )}
                    </div>
                </div>
            )}

            {/* Correlate Node */}
            {activeNode === 'correlate' && (
                <div className="space-y-2.5">
                    <div className="p-3 bg-surface-container-lowest border border-surface-container-high/60 rounded-xl space-y-2">
                        <div className="flex items-center gap-2 text-indigo-400 text-[11px] font-bold">
                            <Layers className="w-3.5 h-3.5" />
                            <span>Causal Topology Isolation</span>
                        </div>
                        <div className="bg-surface-container-low/60 p-2.5 rounded-lg border border-surface-container-high/40 space-y-1.5 text-[10px]">
                            <div className="text-secondary uppercase">Causal Cascade Direction</div>
                            <div className="text-on-surface font-bold text-xs font-mono">
                                {selectedIncident?.impactedServices?.length
                                    ? selectedIncident.impactedServices.join(' ➔ ')
                                    : (selectedIncident?.source || 'redis ➔ api_service')}
                            </div>
                        </div>

                        {selectedIncident?.scoring_breakdown?.candidates &&
                            selectedIncident.scoring_breakdown.candidates.length > 0 && (
                                <div className="bg-surface-container-low/60 p-2.5 rounded-lg border border-surface-container-high/40 space-y-1.5 text-[10px]">
                                    <div className="flex items-center justify-between">
                                        <span className="text-secondary uppercase font-bold">
                                            4-Factor Root-Cause Score
                                        </span>
                                        <span className="text-indigo-400 font-bold">
                                            {selectedIncident.scoring_breakdown.selected_service ?? 'N/A'}
                                        </span>
                                    </div>
                                    <div className="space-y-1.5 max-h-48 overflow-y-auto pr-1">
                                        {selectedIncident.scoring_breakdown.candidates.map((cand) => (
                                            <div
                                                key={cand.anomaly_id}
                                                className="p-2 rounded bg-surface-container-lowest border border-surface-container-high/50 space-y-1"
                                            >
                                                <div className="flex items-center justify-between">
                                                    <span className="font-bold text-on-surface">
                                                        {cand.service_name}{' '}
                                                        <span className="text-secondary font-normal">
                                                            ({cand.metric_name})
                                                        </span>
                                                    </span>
                                                    <span className="text-primary font-bold">
                                                        {cand.total_score}/100
                                                    </span>
                                                </div>
                                                <div className="grid grid-cols-2 gap-x-2 gap-y-0.5 text-[9px] text-secondary">
                                                    <span>Depth: {cand.topological_depth_score}/40</span>
                                                    <span>for: {cand.for_duration_score}/25 ({cand.for_duration_seconds}s)</span>
                                                    <span>Severity: {cand.severity_score}/20</span>
                                                    <span>Deploy: {cand.deploy_proximity_score}/15</span>
                                                </div>
                                            </div>
                                        ))}
                                    </div>
                                </div>
                            )}

                        {selectedIncident?.ruled_out && selectedIncident.ruled_out.length > 0 && (
                            <div className="text-[10px] text-secondary">
                                <span className="text-emerald-500 font-bold">Ruled Out: </span>
                                {Array.isArray(selectedIncident.ruled_out) ? selectedIncident.ruled_out.join(', ') : String(selectedIncident.ruled_out)}
                            </div>
                        )}
                    </div>
                </div>
            )}

            {/* Investigate Node */}
            {activeNode === 'investigate' && (
                <div className="space-y-2.5">
                    <div className="p-3 bg-surface-container-lowest border border-surface-container-high/60 rounded-xl space-y-2 text-[10px]">
                        <div className="flex items-center gap-2 text-emerald-500 text-[11px] font-bold">
                            <Terminal className="w-3.5 h-3.5" />
                            <span>Prometheus Metrics Temporal Isolation</span>
                        </div>
                        <div className="flex items-center justify-between bg-surface-container-low/60 p-2 rounded-lg border border-surface-container-high/40">
                            <span className="text-secondary">Primary Service</span>
                            <span className="text-on-surface font-bold">{selectedIncident?.source || selectedIncident?.impactedServices?.[0] || 'redis'}</span>
                        </div>
                        <div className="flex items-center justify-between bg-surface-container-low/60 p-2 rounded-lg border border-surface-container-high/40">
                            <span className="text-secondary">Root Cause Metric</span>
                            <span className="text-status-critical font-bold">service_down (1.0)</span>
                        </div>
                    </div>
                </div>
            )}

            {/* Retrieval Node */}
            {activeNode === 'retrieval' && (
                <div className="space-y-2.5">
                    <div className="p-3 bg-surface-container-lowest border border-surface-container-high/60 rounded-xl space-y-2 text-[10px]">
                        <div className="flex items-center gap-2 text-cyan-500 text-[11px] font-bold">
                            <Search className="w-3.5 h-3.5" />
                            <span>pgvector + Full-Text Hybrid Retrieval</span>
                        </div>
                        <div className="bg-surface-container-low/60 p-2.5 rounded-lg border border-surface-container-high/40 space-y-1">
                            <div className="text-secondary">Runbook Retrieval Engine</div>
                            <div className="text-on-surface font-semibold">
                                Org-scoped Reciprocal Rank Fusion (pgvector cosine + PostgreSQL tsvector)
                            </div>
                            <div className="text-emerald-500 text-[9px] font-bold">
                                Tenant-isolated KB query for {selectedIncident?.source || selectedIncident?.impactedServices?.[0] || 'affected services'}
                            </div>
                        </div>
                    </div>
                </div>
            )}

            {/* RCA Node */}
            {activeNode === 'rca' && (
                <div className="space-y-2.5">
                    <div className="p-3 bg-surface-container-lowest border border-surface-container-high/60 rounded-xl space-y-2 text-[10px]">
                        <div className="flex items-center gap-2 text-primary text-[11px] font-bold">
                            <BookOpen className="w-3.5 h-3.5" />
                            <span>Gemini LLM Synthesis</span>
                        </div>
                        <div className="flex items-center justify-between bg-surface-container-low/60 p-2 rounded-lg border border-surface-container-high/40">
                            <span className="text-secondary">Reasoning Confidence</span>
                            <span className="text-emerald-500 font-bold">{selectedIncident?.confidence || 90}%</span>
                        </div>
                    </div>
                </div>
            )}

            {/* Human Review Node */}
            {activeNode === 'human_review' && (
                <div className="space-y-2.5">
                    <div className="p-3 bg-surface-container-lowest border border-surface-container-high/60 rounded-xl space-y-2 text-[10px]">
                        <div className="flex items-center gap-2 text-amber-500 text-[11px] font-bold">
                            <ShieldCheck className="w-3.5 h-3.5" />
                            <span>Human-in-the-Loop Checkpoint</span>
                        </div>
                        <div className="bg-surface-container-low/60 p-2.5 rounded-lg border border-surface-container-high/40 space-y-1">
                            <div className="flex items-center justify-between">
                                <span className="text-secondary">Status</span>
                                <span className="text-on-surface font-bold uppercase">{selectedIncident?.status}</span>
                            </div>
                            <div className="flex items-center justify-between border-t border-surface-container-high/40 pt-1">
                                <span className="text-secondary">Slack Broadcast</span>
                                <span className="text-emerald-500 font-bold flex items-center gap-1">
                                    <CheckCircle2 className="w-3 h-3" />
                                    {selectedIncident?.status === 'resolved' ? 'Sent' : 'Pending Sign-off'}
                                </span>
                            </div>
                        </div>
                    </div>
                </div>
            )}
        </div>
    );
};
