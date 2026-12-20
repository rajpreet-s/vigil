import React from 'react';
import { ListFilter, Clock, Layers, Loader2, ShieldAlert, CheckCircle2 } from 'lucide-react';
import { useApp } from '../../../context/AppContext';
import { Badge } from '../../../components/ui/Badge';
import { useIncidents } from '../hooks/useIncidents';
import { parseRcaSummary } from '../utils/formatIncident';

interface IncidentListProps {
    isMini?: boolean;
    onExpandList?: () => void;
    className?: string;
    onSelectIncident?: (id: string) => void;
}

export const IncidentList: React.FC<IncidentListProps> = ({
    isMini = false,
    onExpandList,
    className = '',
    onSelectIncident,
}) => {
    const {
        selectedIncidentId,
        setSelectedIncidentId,
        filterSeverity,
        activeOrg,
    } = useApp();

    const {
        incidents: apiIncidents,
        isLoading,
        isFetchingMore,
        hasMore,
        sentinelRef,
    } = useIncidents({ severity: filterSeverity, orgId: activeOrg?.id });

    // Auto-select the first incident from the API if none selected or selected ID invalid
    React.useEffect(() => {
        if (apiIncidents.length > 0 && (!selectedIncidentId || !apiIncidents.some(i => i.id === selectedIncidentId))) {
            setSelectedIncidentId(apiIncidents[0].id);
        }
    }, [apiIncidents, selectedIncidentId, setSelectedIncidentId]);

    const [filterStatus, setFilterStatus] = React.useState<'all' | 'active' | 'resolved'>('all');

    // Map API incidents to clean display cards
    const displayIncidents = apiIncidents.map(inc => {
        const parsed = parseRcaSummary(inc.rca_summary, inc.services_affected);
        const rawStatus = (inc.status || '').toUpperCase();
        const normalizedStatus =
            rawStatus === 'APPROVED' || rawStatus === 'RESOLVED'
                ? 'resolved'
                : rawStatus === 'DISMISSED'
                  ? 'dismissed'
                  : 'reviewing';

        return {
            id: inc.id,
            shortId: inc.id.length > 12 ? `inc-${inc.id.slice(0, 8)}` : inc.id,
            title: parsed.cleanTitle,
            rootCauseService: parsed.rootCauseService,
            status: normalizedStatus,
            severity: 'critical' as const,
            timestamp: new Date(inc.started_at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }),
            alertsCount: inc.anomaly_count,
            servicesAffected: inc.services_affected,
            mttrSeconds: inc.mttr_seconds ?? null,
            isFlapping: Boolean(inc.is_flapping),
            flapCount: inc.flap_count ?? 0,
            summarySnippet: (parsed?.cleanSummary || parsed?.q1WhatBroke || '').split('\n')[0].replace(/^•\s*/, ''),
        };
    });

    const filteredIncidents = displayIncidents.filter((inc) => {
        if (filterStatus === 'active') {
            return inc.status !== 'resolved' && inc.status !== 'dismissed';
        }
        if (filterStatus === 'resolved') {
            return inc.status === 'resolved' || inc.status === 'dismissed';
        }
        return true;
    });

    // Auto-select the first incident from the filtered list if none selected or invalid
    React.useEffect(() => {
        if (filteredIncidents.length > 0 && (!selectedIncidentId || !filteredIncidents.some(i => i.id === selectedIncidentId))) {
            setSelectedIncidentId(filteredIncidents[0].id);
        }
    }, [filteredIncidents, selectedIncidentId, setSelectedIncidentId]);

    const handleIncidentClick = (id: string) => {
        setSelectedIncidentId(id);
        onSelectIncident?.(id);
    };

    // Render Compact Mini Strip (56px) when agent trace is expanded on smaller screens
    if (isMini) {
        return (
            <div className={`w-[56px] border-r border-surface-container-high/40 flex flex-col items-center justify-between py-3 bg-surface-container-low/95 backdrop-blur-md select-none z-10 ${className}`}>
                <button
                    onClick={onExpandList}
                    title="Incident Queue (Click to Expand List)"
                    className="p-2 rounded-xl bg-surface-container-high hover:bg-surface-container-highest text-primary transition-all border border-surface-container-highest flex items-center justify-center"
                >
                    <ListFilter className="w-4 h-4" />
                </button>

                <div className="flex-1 w-full flex flex-col items-center justify-start gap-3.5 py-4 overflow-y-auto scrollbar-thin">
                    {filteredIncidents.map((inc) => {
                        const isSelected = selectedIncidentId === inc.id;
                        const isInactive = inc.status === 'resolved' || inc.status === 'dismissed';

                        let itemStyle = 'bg-surface-container-high/40 text-secondary border-surface-container-high';
                        if (isSelected) {
                            itemStyle = 'bg-primary text-on-primary border-primary shadow-lg shadow-primary/30 font-bold';
                        } else if (isInactive) {
                            itemStyle = 'bg-surface-container-low text-secondary/40 border-transparent';
                        }

                        return (
                            <button
                                key={inc.id}
                                onClick={() => handleIncidentClick(inc.id)}
                                title={`${inc.title} (${inc.timestamp}) - ${inc.rootCauseService}`}
                                className={`w-9 h-9 rounded-xl flex items-center justify-center border transition-all z-10 hover:scale-105 ${itemStyle}`}
                            >
                                <ShieldAlert className="w-4 h-4" />
                            </button>
                        );
                    })}
                </div>

                <span className="text-[10px] font-mono font-bold text-primary bg-primary/10 px-1.5 py-0.5 rounded border border-primary/20">
                    {filteredIncidents.length}
                </span>
            </div>
        );
    }

    return (
        <div className={`w-full lg:w-72 border-r border-surface-container-high/40 flex flex-col min-w-0 overflow-y-auto bg-surface-container-low/80 backdrop-blur-md select-none ${className}`}>
            <div className="p-3.5 border-b border-surface-container-high/40 flex items-center justify-between bg-surface-container/90 sticky top-0 z-10">
                <div className="flex items-center gap-2">
                    <ListFilter className="w-3.5 h-3.5 text-primary" />
                    <span className="text-[11px] font-bold text-on-surface uppercase tracking-wider font-mono">
                        Incident Queue ({filteredIncidents.length})
                    </span>
                </div>
                <div className="flex gap-1 bg-surface-container-lowest p-0.5 rounded-lg border border-surface-container-high">
                    {(['all', 'active', 'resolved'] as const).map((tab) => (
                        <button
                            key={tab}
                            onClick={() => setFilterStatus(tab)}
                            className={`text-[10px] px-2 py-0.5 rounded font-mono font-bold capitalize transition-all ${
                                filterStatus === tab
                                    ? 'bg-surface-container-high text-on-surface shadow-sm'
                                    : 'text-secondary hover:text-on-surface'
                            }`}
                        >
                            {tab}
                        </button>
                    ))}
                </div>
            </div>

            {isLoading && filteredIncidents.length === 0 ? (
                <div className="p-8 flex flex-col items-center justify-center gap-3 text-secondary/70">
                    <Loader2 className="w-5 h-5 animate-spin text-primary" />
                    <span className="text-xs font-mono">Fetching telemetry incidents...</span>
                </div>
            ) : filteredIncidents.length === 0 ? (
                <div className="p-6 text-center flex flex-col items-center justify-center gap-2.5 text-secondary my-auto min-h-[200px]">
                    <div className="w-9 h-9 rounded-full bg-emerald-500/10 text-emerald-500 flex items-center justify-center border border-emerald-500/20">
                        <CheckCircle2 className="w-4 h-4" />
                    </div>
                    <div>
                        <div className="font-semibold text-xs text-on-surface">No {filterStatus !== 'all' ? filterStatus : ''} Incidents</div>
                        <div className="text-[11px] text-secondary mt-1 leading-relaxed max-w-[200px] mx-auto">
                            {filterStatus !== 'all' ? (
                                <>
                                    No {filterStatus} outages.{' '}
                                    <button
                                        onClick={() => setFilterStatus('all')}
                                        className="text-primary underline font-medium hover:brightness-110"
                                    >
                                        Show all
                                    </button>
                                </>
                            ) : (
                                'Cluster telemetry nominal. Webhook receiver active.'
                            )}
                        </div>
                    </div>
                </div>
            ) : (
                <div className="divide-y divide-surface-container-high/30">
                    {filteredIncidents.map((inc) => {
                        const isSelected = selectedIncidentId === inc.id;
                        const isInactive = inc.status === 'resolved' || inc.status === 'dismissed';
                        return (
                            <div
                                key={inc.id}
                                onClick={() => setSelectedIncidentId(inc.id)}
                                className={`p-3.5 cursor-pointer transition-all border-b border-surface-container-high/20 ${
                                    isSelected
                                        ? 'bg-primary/10 border-l-4 border-primary shadow-sm'
                                        : 'hover:bg-surface-container-high/20 border-l-4 border-transparent'
                                } ${isInactive ? 'opacity-70 hover:opacity-100' : ''}`}
                            >
                                <div className="flex items-center justify-between gap-2 mb-1.5">
                                    <span className="text-[10px] font-mono text-primary/80 font-bold bg-primary/10 px-1.5 py-0.5 rounded border border-primary/20">
                                        {inc.shortId}
                                    </span>
                                    <div className="flex items-center gap-1.5">
                                        {inc.isFlapping && (
                                            <span className="text-[9px] font-mono px-1.5 py-0.5 rounded font-bold bg-amber-500/15 text-amber-600 dark:text-amber-400 border border-amber-500/30">
                                                FLAPPING
                                            </span>
                                        )}
                                        {inc.mttrSeconds != null && (
                                            <span className="text-[9px] font-mono px-1.5 py-0.5 rounded font-semibold bg-sky-500/10 text-sky-600 dark:text-sky-400 border border-sky-500/20">
                                                {inc.mttrSeconds < 60
                                                    ? `${inc.mttrSeconds}s`
                                                    : `${Math.round(inc.mttrSeconds / 60)}m`}
                                            </span>
                                        )}
                                        {inc.status === 'resolved' ? (
                                            <span className="text-[10px] font-mono px-2 py-0.5 rounded font-semibold bg-emerald-500/10 text-emerald-600 dark:text-emerald-400 border border-emerald-500/20">
                                                RESOLVED
                                            </span>
                                        ) : inc.status === 'dismissed' ? (
                                            <span className="text-[10px] font-mono px-2 py-0.5 rounded font-semibold bg-secondary/15 text-secondary border border-secondary/20">
                                                DISMISSED
                                            </span>
                                        ) : (
                                            <Badge
                                                variant={
                                                    inc.severity === 'critical' ? 'critical' : 'warning'
                                                }
                                                category="severity"
                                            >
                                                {inc.severity}
                                            </Badge>
                                        )}
                                    </div>
                                </div>

                                <h3 className="font-bold text-on-surface leading-snug text-xs tracking-tight mb-1">
                                    {inc.title}
                                </h3>

                                <p className="text-[11px] text-secondary line-clamp-2 mb-2.5 leading-relaxed font-sans">
                                    {inc.summarySnippet}
                                </p>

                                <div className="flex items-center justify-between text-[10px] font-mono text-secondary/70 pt-1 border-t border-surface-container-high/20">
                                    <span className="flex items-center gap-1 text-on-surface/80 font-semibold">
                                        <span className="w-1.5 h-1.5 rounded-full bg-status-critical" />
                                        {inc.rootCauseService}
                                    </span>
                                    <div className="flex items-center gap-2">
                                        <span className="flex items-center gap-1">
                                            <Clock className="w-3 h-3 text-secondary/40" />
                                            {inc.timestamp}
                                        </span>
                                        <span className="flex items-center gap-1">
                                            <Layers className="w-3 h-3 text-secondary/40" />
                                            {inc.alertsCount}
                                        </span>
                                    </div>
                                </div>
                            </div>
                        );
                    })}

                    {/* Infinite Scroll Sentinel Element */}
                    <div ref={sentinelRef} className="p-3 text-center">
                        {isFetchingMore && (
                            <div className="flex items-center justify-center gap-2 text-xs text-secondary py-2">
                                <Loader2 className="w-3.5 h-3.5 animate-spin text-primary" />
                                <span>Loading more...</span>
                            </div>
                        )}
                        {!hasMore && displayIncidents.length > 0 && (
                            <span className="text-[10px] text-secondary/40 uppercase tracking-widest font-mono">
                                End of Incidents List
                            </span>
                        )}
                    </div>
                </div>
            )}
        </div>
    );
};
