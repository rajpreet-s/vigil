export interface TimelineEvent {
  time: string;
  event: string;
  status: 'error' | 'warning' | 'info' | 'success';
}

export interface RootCauseCandidateScore {
  service_name: string;
  metric_name: string;
  anomaly_id: string;
  severity: string;
  detected_at: string;
  effective_onset_at: string;
  for_duration_seconds: number;
  anomalous_upstream_count: number;
  anomalous_downstream_count: number;
  topological_depth_score: number;
  for_duration_score: number;
  severity_score: number;
  deploy_proximity_score: number;
  total_score: number;
}

export interface RootCauseScoringBreakdown {
  algorithm: 'topological-weighted-v1';
  selected_service: string | null;
  confidence: 'HIGH' | 'MEDIUM' | 'LOW';
  weights: {
    topological_depth: number;
    for_duration: number;
    severity: number;
    deploy_proximity: number;
  };
  candidates: RootCauseCandidateScore[];
}

export interface Incident {
  id: string;
  title: string;
  status:
    | 'reviewing'
    | 'resolved'
    | 'dismissed'
    | 'open'
    | 'pending_review'
    | 'approved'
    | 'processing'
    | 'failed'
    | string;
  severity: 'critical' | 'warning' | 'info';
  timestamp: string;
  source: string;
  alertsCount: number;
  confidence: number;
  suspectedRootCause: string;
  impactedServices: string[];
  timeline: TimelineEvent[];
  anomalies?: any[];
  causal_chain?: any[];
  blast_radius?: string[];
  ruled_out?: any[];
  fix_steps?: any[];
  root_cause_metric?: { metric?: string; at?: string } | null;
  scoring_breakdown?: RootCauseScoringBreakdown | null;
  resolved_at?: string | null;
  mttr_seconds?: number | null;
  auto_resolved?: boolean;
  is_flapping?: boolean;
  flap_count?: number;
}

export type ConnectionState = 'connected' | 'reconnecting' | 'disconnected';

export interface ApiIncident {
  id: string;
  thread_id: string;
  status:
    | 'OPEN'
    | 'PENDING_REVIEW'
    | 'APPROVED'
    | 'DISMISSED'
    | 'PROCESSING'
    | 'FAILED'
    | 'RESOLVED'
    | string;
  services_affected: string[];
  root_cause_service: string | null;
  rca_summary: string | null;
  confidence: string | null;
  started_at: string;
  updated_at: string;
  resolved_at: string | null;
  mttr_seconds?: number | null;
  auto_resolved?: boolean;
  is_flapping?: boolean;
  flap_count?: number;
  scoring_breakdown?: RootCauseScoringBreakdown | null;
  anomaly_count: number;
}

export interface PaginatedIncidentsResponse {
  data: ApiIncident[];
  nextCursor: string | null;
  hasMore: boolean;
  total: number;
}
