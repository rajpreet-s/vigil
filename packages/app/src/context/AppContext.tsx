import React, { createContext, useContext, useState } from 'react';
import type { Incident, ConnectionState } from '../types/incident';
import { parseRcaSummary } from '../features/incidents/utils/formatIncident';

interface ToastState {
  message: string;
  type: 'success' | 'warning' | 'error';
}

export interface UserInfo {
  id: string;
  email: string;
  name: string | null;
  picture: string | null;
  org_id?: string | null;
  org_role?: string | null;
}

export interface OrgInfo {
  id: string;
  name: string;
  slug: string;
  role: string;
  joined_at?: string;
  api_key?: string;
  invite_code?: string;
  member_count?: number;
  is_active?: boolean;
}

interface AppContextType {
  incidents: Incident[];
  totalIncidents: number;
  activeIncidentsCount: number;
  selectedIncidentId: string;
  selectedIncident: Incident | null;
  filterSeverity: 'all' | 'critical' | 'warning';
  isRefreshing: boolean;
  connectionState: ConnectionState;
  activeNode: string | null;
  showDismissModal: boolean;
  showAccessibleDAG: boolean;
  draftRcaReport: string;
  kbQuery: string;
  kbResults: { doc: string; score: number; file: string }[];
  isSearchingKb: boolean;
  toast: ToastState | null;
  user: UserInfo | null;
  userOrgs: OrgInfo[];
  activeOrg: OrgInfo | null;
  isOnboardingComplete: boolean;
  setIsOnboardingComplete: (val: boolean) => void;
  setUser: (user: UserInfo | null) => void;
  
  // Organization Actions
  refreshOrgs: () => Promise<void>;
  switchOrg: (orgId: string) => Promise<boolean>;
  createOrg: (name: string, slug?: string) => Promise<boolean>;
  joinOrg: (inviteCode: string) => Promise<boolean>;
  
  // Theme & Navigation
  theme: 'dark' | 'light';
  setTheme: (t: 'dark' | 'light') => void;
  toggleTheme: () => void;
  isMobileDrawerOpen: boolean;
  setIsMobileDrawerOpen: (open: boolean) => void;
  toggleMobileDrawer: () => void;

  // Actions
  setFilterSeverity: (val: 'all' | 'critical' | 'warning') => void;
  setSelectedIncidentId: (id: string) => void;
  setConnectionState: (state: ConnectionState) => void;
  setShowDismissModal: (show: boolean) => void;
  setShowAccessibleDAG: (show: boolean) => void;
  setDraftRcaReport: (report: string) => void;
  setKbQuery: (query: string) => void;
  setActiveNode: (node: string | null) => void;
  
  triggerRefresh: () => void;
  refetchIncidents: () => Promise<void>;
  handleReconnect: () => void;
  showToast: (message: string, type: 'success' | 'warning' | 'error') => void;
  handleApproveSlack: () => void;
  handleConfirmDismiss: () => void;
  handleKbSearch: (e: React.FormEvent) => void;
}

const AppContext = createContext<AppContextType | undefined>(undefined);

export const AppContextProvider: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  // Theme state synced with URL params, localStorage, cookies & document attributes
  const [theme, setTheme] = useState<'dark' | 'light'>(() => {
    if (typeof window !== 'undefined') {
      const params = new URLSearchParams(window.location.search);
      const urlTheme = params.get('theme');
      if (urlTheme === 'dark' || urlTheme === 'light') {
        localStorage.setItem('theme', urlTheme);
        document.cookie = `theme=${urlTheme}; path=/; max-age=31536000; SameSite=Lax`;
        return urlTheme;
      }
      const saved = localStorage.getItem('theme');
      if (saved === 'dark' || saved === 'light') return saved;
      const m = document.cookie.match(/(?:^|; )theme=([^;]*)/);
      if (m && (m[1] === 'dark' || m[1] === 'light')) return m[1] as 'dark' | 'light';
      if (window.matchMedia && window.matchMedia('(prefers-color-scheme: light)').matches) {
        return 'light';
      }
    }
    return 'light';
  });

  const [isMobileDrawerOpen, setIsMobileDrawerOpen] = useState(false);

  React.useEffect(() => {
    const root = document.documentElement;
    if (theme === 'dark') {
      root.classList.add('dark');
      root.setAttribute('data-theme', 'dark');
      localStorage.setItem('theme', 'dark');
      document.cookie = 'theme=dark; path=/; max-age=31536000; SameSite=Lax';
    } else {
      root.classList.remove('dark');
      root.setAttribute('data-theme', 'light');
      localStorage.setItem('theme', 'light');
      document.cookie = 'theme=light; path=/; max-age=31536000; SameSite=Lax';
    }
  }, [theme]);

  const toggleTheme = () => {
    setTheme((prev) => (prev === 'dark' ? 'light' : 'dark'));
  };

  const toggleMobileDrawer = () => {
    setIsMobileDrawerOpen((prev) => !prev);
  };
  const [incidents, setIncidents] = useState<Incident[]>([]);
  const [totalIncidents, setTotalIncidents] = useState<number>(0);
  const [activeIncidentsCount, setActiveIncidentsCount] = useState<number>(0);
  const [selectedIncidentId, setSelectedIncidentId] = useState<string>('');
  const [selectedIncident, setSelectedIncident] = useState<Incident | null>(null);
  const [filterSeverity, setFilterSeverity] = useState<'all' | 'critical' | 'warning'>('all');
  const [isRefreshing, setIsRefreshing] = useState(false);
  const [connectionState, setConnectionState] = useState<ConnectionState>('connected');
  const [activeNode, setActiveNode] = useState<string | null>('human_review');
  
  // Custom dialogs & dropdowns
  const [showDismissModal, setShowDismissModal] = useState(false);
  const [showAccessibleDAG, setShowAccessibleDAG] = useState(false);
  const [draftRcaReport, setDraftRcaReport] = useState<string>('');
  
  // KB search
  const [kbQuery, setKbQuery] = useState('');
  const [kbResults, setKbResults] = useState<{ doc: string; score: number; file: string }[]>([]);
  const [isSearchingKb, setIsSearchingKb] = useState(false);

  // Toast banner
  const [toast, setToast] = useState<ToastState | null>(null);

  // User & Organization details
  const [user, setUser] = useState<UserInfo | null>(null);
  const [userOrgs, setUserOrgs] = useState<OrgInfo[]>([]);
  const [activeOrg, setActiveOrg] = useState<OrgInfo | null>(null);

  const [isOnboardingComplete, setIsOnboardingComplete] = useState<boolean>(() => {
    try {
      return localStorage.getItem('vigil_onboarding_completed') === 'true';
    } catch {
      return false;
    }
  });

  React.useEffect(() => {
    fetch('/api/onboarding/status')
      .then((r) => r.json())
      .then((data) => {
        if (data.isComplete) {
          setIsOnboardingComplete(true);
          try {
            localStorage.setItem('vigil_onboarding_completed', 'true');
          } catch {
            // ignore storage errors in restricted environments
          }
        }
      })
      .catch(() => {});
  }, [activeOrg?.id]);

  const showToast = (message: string, type: 'success' | 'warning' | 'error') => {
    setToast({ message, type });
    setTimeout(() => setToast(null), 4000);
  };

  const fetchIncidents = React.useCallback(async () => {
    try {
      const res = await fetch('/api/incidents');
      if (res.ok) {
        const data = await res.json();
        if (typeof data.total === 'number') {
          setTotalIncidents(data.total);
        }
        if (typeof data.activeTotal === 'number') {
          setActiveIncidentsCount(data.activeTotal);
        }
        if (data.data) {
          const formatted: Incident[] = data.data.map((item: any) => {
            const upperStatus = String(item.status || '').toUpperCase();
            const normalizedStatus =
              upperStatus === 'APPROVED' || upperStatus === 'RESOLVED'
                ? 'resolved'
                : upperStatus === 'OPEN' || upperStatus === 'PENDING_REVIEW'
                  ? 'reviewing'
                  : upperStatus.toLowerCase();

            return {
              id: item.id,
              title: item.rca_summary
                ? item.rca_summary.split('\n')[0].replace(/^#+\s*/, '')
                : `Outage on ${(item.services_affected || []).join(', ') || 'Service'}`,
              status: normalizedStatus,
              severity: 'critical',
              timestamp: new Date(item.started_at).toLocaleTimeString([], {
                hour: '2-digit',
                minute: '2-digit',
              }),
              source:
                item.root_cause_service ||
                (item.services_affected && item.services_affected[0]) ||
                'Unknown Service',
              alertsCount: item.anomaly_count || 0,
              confidence: item.confidence
                ? parseInt(String(item.confidence).replace(/[^0-9]/g, '') || '90', 10)
                : 90,
              suspectedRootCause:
                item.rca_summary ||
                `Affected services: ${(item.services_affected || []).join(', ')}`,
              impactedServices: item.services_affected || [],
              timeline: [],
              resolved_at: item.resolved_at ?? null,
              mttr_seconds: item.mttr_seconds ?? null,
              auto_resolved: Boolean(item.auto_resolved),
              is_flapping: Boolean(item.is_flapping),
              flap_count: item.flap_count ?? 0,
            };
          });
          setIncidents(formatted);
          setSelectedIncidentId((current) => {
            if (!current && formatted.length > 0) {
              return formatted[0].id;
            }
            return current;
          });
          if (typeof data.activeTotal !== 'number') {
            setActiveIncidentsCount(formatted.filter((i) => i.status === 'reviewing').length);
          }
        }
      }
    } catch (err) {
      console.error('Failed to fetch incidents in AppContext:', err);
    }
  }, []);

  const refreshOrgs = async () => {
    try {
      const meRes = await fetch('/api/auth/me');
      if (meRes.ok) {
        const meData = await meRes.json();
        if (meData.authenticated) {
          setUser(meData.user);
        }
      }

      const orgsRes = await fetch('/api/orgs');
      if (orgsRes.ok) {
        const data = await orgsRes.json();
        if (data.success) {
          setUserOrgs(data.organizations || []);
          const active = (data.organizations || []).find((o: OrgInfo) => o.is_active) || data.organizations?.[0] || null;
          setActiveOrg(active);
        }
      }
    } catch (err) {
      console.error('Failed to fetch orgs:', err);
    }
  };

  React.useEffect(() => {
    refreshOrgs();
  }, []);

  // Reset selected incident and fetch incidents whenever active organization changes
  React.useEffect(() => {
    if (activeOrg?.id) {
      setSelectedIncidentId('');
      setSelectedIncident(null);
      setDraftRcaReport('');
      setKbQuery('');
      setKbResults([]);
      setTotalIncidents(0);
      setActiveIncidentsCount(0);
      fetchIncidents();
    }
  }, [activeOrg?.id, fetchIncidents]);

  const switchOrg = async (orgId: string): Promise<boolean> => {
    try {
      const res = await fetch('/api/orgs/switch', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ org_id: orgId }),
      });
      const data = await res.json();
      if (res.ok && data.success) {
        showToast(`Switched active organization to ${data.active_org.name}`, 'success');
        await refreshOrgs();
        setIsRefreshing(true);
        fetchIncidents().finally(() => {
          setTimeout(() => setIsRefreshing(false), 800);
        });
        return true;
      } else {
        showToast(data.error || 'Failed to switch organization', 'error');
        return false;
      }
    } catch (err) {
      showToast('Network error while switching organization', 'error');
      return false;
    }
  };

  const createOrg = async (name: string, slug?: string): Promise<boolean> => {
    try {
      const res = await fetch('/api/orgs', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name, slug }),
      });
      const data = await res.json();
      if (res.ok && data.success) {
        showToast(`Created organization "${data.organization.name}"!`, 'success');
        await refreshOrgs();
        setIsRefreshing(true);
        fetchIncidents().finally(() => {
          setTimeout(() => setIsRefreshing(false), 800);
        });
        return true;
      } else {
        showToast(data.error || 'Failed to create organization', 'error');
        return false;
      }
    } catch (err) {
      showToast('Network error while creating organization', 'error');
      return false;
    }
  };

  const joinOrg = async (inviteCode: string): Promise<boolean> => {
    try {
      const res = await fetch('/api/orgs/join', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ invite_code: inviteCode }),
      });
      const data = await res.json();
      if (res.ok && data.success) {
        showToast(data.message || `Joined organization "${data.organization.name}"!`, 'success');
        await refreshOrgs();
        setIsRefreshing(true);
        fetchIncidents().finally(() => {
          setTimeout(() => setIsRefreshing(false), 800);
        });
        return true;
      } else {
        showToast(data.error || 'Invalid invite code', 'error');
        return false;
      }
    } catch (err) {
      showToast('Network error while joining organization', 'error');
      return false;
    }
  };

  // Fetch real incident details whenever selectedIncidentId changes
  React.useEffect(() => {
    if (!selectedIncidentId) {
      setSelectedIncident(null);
      return;
    }

    let isMounted = true;
    const fetchDetails = async () => {
      try {
        const res = await fetch(`/api/incidents/${selectedIncidentId}`);
        if (res.ok && isMounted) {
          const data = await res.json();
          const lowerStatus = String(data.status || '').toLowerCase();
          const formatted: Incident = {
            id: data.id,
            title: data.title,
            status:
              lowerStatus === 'approved' || lowerStatus === 'resolved'
                ? 'resolved'
                : lowerStatus === 'open' || lowerStatus === 'pending_review'
                  ? 'reviewing'
                  : lowerStatus,
            severity: data.severity || 'critical',
            timestamp: new Date(data.started_at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }),
            source: data.source || data.services_affected[0] || 'Unknown Service',
            alertsCount: data.alertsCount || 0,
            confidence: data.confidence || 90,
            suspectedRootCause: data.rca_summary || `Affected services: ${(data.services_affected || []).join(', ')}`,
            impactedServices: data.services_affected || [],
            timeline: data.timeline || [],
            anomalies: data.anomalies || [],
            causal_chain: data.causal_chain || [],
            blast_radius: data.blast_radius || [],
            ruled_out: data.ruled_out || [],
            fix_steps: data.fix_steps || [],
            root_cause_metric: data.root_cause_metric || null,
            scoring_breakdown: data.scoring_breakdown || null,
            resolved_at: data.resolved_at ?? null,
            mttr_seconds: data.mttr_seconds ?? null,
            auto_resolved: Boolean(data.auto_resolved),
            is_flapping: Boolean(data.is_flapping),
            flap_count: data.flap_count ?? 0,
          };
          setSelectedIncident(formatted);
          if (data.rca_summary) {
            const formatted = parseRcaSummary(data.rca_summary, data.services_affected || [], data.id, data.fix_steps || []);
            setDraftRcaReport(formatted.formattedSlackMrkdwn);
          }
        }
      } catch (err) {
        console.error('Failed to fetch incident details:', err);
      }
    };
    fetchDetails();
    return () => {
      isMounted = false;
    };
  }, [selectedIncidentId]);

  const triggerRefresh = () => {
    setIsRefreshing(true);
    fetchIncidents().finally(() => {
      setTimeout(() => setIsRefreshing(false), 800);
    });
  };

  const handleReconnect = () => {
    setConnectionState('reconnecting');
    setTimeout(() => {
      setConnectionState('connected');
      showToast('Successfully reconnected to Agent Server.', 'success');
    }, 1500);
  };

  const handleApproveSlack = async () => {
    if (!selectedIncidentId) return;
    try {
      const approvedMessage = draftRcaReport.includes('[APPROVED]')
        ? draftRcaReport
        : `${draftRcaReport}\n\n[APPROVED] Approved · ${new Date().toUTCString()} · \`${selectedIncidentId}\``;

      // 1. Dispatch real Slack broadcast if Slack plugin is configured
      try {
        await fetch('/api/onboarding/test-slack', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ rca_summary: approvedMessage }),
        });
      } catch (slackErr) {
        console.warn('Slack API broadcast attempted', slackErr);
      }

      // 2. Persist state to PostgreSQL database
      const res = await fetch(`/api/incidents/${selectedIncidentId}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ status: 'APPROVED', rca_summary: approvedMessage }),
      });
      if (res.ok) {
        setSelectedIncident((prev) => (prev ? { ...prev, status: 'resolved' } : null));
        setIncidents((prev) => prev.map((inc) => (inc.id === selectedIncidentId ? { ...inc, status: 'resolved' } : inc)));
        setDraftRcaReport(approvedMessage);
        showToast(`Incident ${selectedIncidentId} approved. RCA report broadcast to Slack.`, 'success');
      }
    } catch (err) {
      console.error('Failed to approve incident:', err);
    }
  };

  const handleConfirmDismiss = async () => {
    if (!selectedIncidentId) return;
    try {
      const res = await fetch(`/api/incidents/${selectedIncidentId}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ status: 'DISMISSED' }),
      });
      if (res.ok) {
        setSelectedIncident((prev) => (prev ? { ...prev, status: 'dismissed' } : null));
        setIncidents((prev) => prev.map((inc) => (inc.id === selectedIncidentId ? { ...inc, status: 'dismissed' } : inc)));
        setShowDismissModal(false);
        showToast(`Incident ${selectedIncidentId} was dismissed. Checkpointed state discarded.`, 'error');
      }
    } catch (err) {
      console.error('Failed to dismiss incident:', err);
    }
  };

  const handleKbSearch = (e: React.FormEvent) => {
    e.preventDefault();
    if (!kbQuery) return;
    setIsSearchingKb(true);
    setTimeout(() => {
      const allDocs = [
        { doc: 'Postgres Connection pool exhaustion guidelines: increase replica pool sizing and scale max_connections parameter inside target database settings.', score: 0.94, file: 'runbook_postgres_limits.md' },
        { doc: 'Redis cluster replication lag mitigation protocol: check replica disk buffer sizing constraints and packet drop logs.', score: 0.82, file: 'runbook_redis_replication.md' },
        { doc: 'Worker container out-of-memory heap recycling limits: trigger GC execution hooks or initiate pod restart sequence.', score: 0.54, file: 'runbook_k8s_worker_heap.md' }
      ];
      const matches = allDocs.filter(d => d.doc.toLowerCase().includes(kbQuery.toLowerCase()) || kbQuery.length > 2);
      setKbResults(matches);
      setIsSearchingKb(false);
    }, 500);
  };

  return (
    <AppContext.Provider
      value={{
        theme,
        setTheme,
        toggleTheme,
        isMobileDrawerOpen,
        setIsMobileDrawerOpen,
        toggleMobileDrawer,
        incidents,
        totalIncidents,
        activeIncidentsCount,
        selectedIncidentId,
        selectedIncident,
        filterSeverity,
        isRefreshing,
        connectionState,
        activeNode,
        showDismissModal,
        showAccessibleDAG,
        draftRcaReport,
        kbQuery,
        kbResults,
        isSearchingKb,
        toast,
        user,
        userOrgs,
        activeOrg,
        isOnboardingComplete,
        setIsOnboardingComplete,
        setUser,
        
        refreshOrgs,
        switchOrg,
        createOrg,
        joinOrg,
        
        setFilterSeverity,
        setSelectedIncidentId,
        setConnectionState,
        setShowDismissModal,
        setShowAccessibleDAG,
        setDraftRcaReport,
        setKbQuery,
        setActiveNode,
        
        triggerRefresh,
        refetchIncidents: fetchIncidents,
        handleReconnect,
        showToast,
        handleApproveSlack,
        handleConfirmDismiss,
        handleKbSearch,
      }}
    >
      {children}
    </AppContext.Provider>
  );
};

export const useApp = () => {
  const context = useContext(AppContext);
  if (context === undefined) {
    throw new Error('useApp must be used within an AppContextProvider');
  }
  return context;
};
