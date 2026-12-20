import React, { useState } from 'react';
import { Search } from 'lucide-react';

interface RunbookSearchResultItem {
  id: string;
  external_id: string;
  title: string;
  service_name: string | null;
  file_path: string | null;
  content: string;
  rrf_score: number;
  vector_similarity: number;
  fts_score: number;
}

export const RunbookSearch: React.FC = () => {
  const [query, setQuery] = useState('');
  const [results, setResults] = useState<RunbookSearchResultItem[]>([]);
  const [searchMode, setSearchMode] = useState<'hybrid' | 'keyword' | null>(null);
  const [isSearching, setIsSearching] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [hasSearched, setHasSearched] = useState(false);

  const handleSearch = async (e: React.FormEvent) => {
    e.preventDefault();
    const trimmed = query.trim();
    if (!trimmed) return;

    setIsSearching(true);
    setError(null);
    setHasSearched(true);

    try {
      const res = await fetch(
        `/api/runbooks/search?q=${encodeURIComponent(trimmed)}&limit=5`,
        { credentials: 'include' }
      );
      const data = await res.json();
      if (!res.ok || !data.success) {
        setResults([]);
        setError(data.error || 'Failed to search runbooks');
      } else {
        setResults(Array.isArray(data.results) ? data.results : []);
        setSearchMode(data.mode === 'hybrid' ? 'hybrid' : 'keyword');
      }
    } catch {
      setResults([]);
      setError('Network error while querying runbooks');
    } finally {
      setIsSearching(false);
    }
  };

  return (
    <div className="flex-1 p-4 sm:p-6 lg:p-8 overflow-y-auto space-y-6 max-w-5xl">
      <div className="border-b border-surface-container-high/40 pb-4">
        <h3 className="text-xl font-bold font-display text-on-surface mb-2">
          Runbook Hybrid Knowledge Base
        </h3>
        <p className="text-sm text-secondary">
          Search organization-scoped runbooks using pgvector semantic similarity and PostgreSQL
          full-text search (Reciprocal Rank Fusion) to feed LLM analysis prompts.
        </p>
      </div>

      {/* Hybrid search box */}
      <div className="bg-surface-container-low border border-surface-container-high/60 rounded-xl p-4 sm:p-6 shadow-sm">
        <form onSubmit={handleSearch} className="space-y-4">
          <label
            htmlFor="kb-query"
            className="text-xs font-bold text-on-surface uppercase tracking-wider block"
          >
            pgvector + Full-Text Hybrid Query
          </label>
          <div className="flex flex-col sm:flex-row gap-3">
            <div className="relative flex-1">
              <Search className="absolute left-3 top-2.5 w-4 h-4 text-secondary" />
              <input
                id="kb-query"
                type="text"
                placeholder="Search corpus (e.g. 'connection pool', 'eviction storm', 'certificate expiry')..."
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                className="w-full bg-surface-container-lowest border border-outline-variant/60 rounded-lg pl-10 pr-4 py-2 text-sm text-on-surface placeholder:text-secondary/60 focus:outline focus:outline-2 focus:outline-primary transition-all"
              />
            </div>
            <button
              type="submit"
              disabled={isSearching || !query.trim()}
              className="bg-primary hover:brightness-110 text-on-primary font-semibold text-xs px-5 py-2.5 rounded-lg transition-all shadow flex items-center justify-center shrink-0 disabled:opacity-50"
            >
              {isSearching ? 'Searching...' : 'Hybrid Search'}
            </button>
          </div>
        </form>

        {error && (
          <div className="mt-4 text-xs text-status-critical bg-status-critical/10 border border-status-critical/25 rounded-lg px-3 py-2">
            {error}
          </div>
        )}

        {/* Hybrid RRF results output */}
        {results.length > 0 && (
          <div className="mt-6 space-y-3 animate-fadeIn">
            <div className="flex items-center justify-between gap-2">
              <span className="text-[10px] text-secondary font-mono uppercase block">
                Ranked Runbook Matches
              </span>
              {searchMode && (
                <span className="text-[10px] font-mono uppercase px-2 py-0.5 rounded bg-primary/10 text-primary border border-primary/25">
                  Mode: {searchMode === 'hybrid' ? 'Hybrid (pgvector + FTS RRF)' : 'Keyword FTS'}
                </span>
              )}
            </div>
            <div className="space-y-3">
              {results.map((res) => (
                <div
                  key={res.id || res.external_id}
                  className="bg-surface-container border border-surface-container-high/60 p-4 rounded-lg flex flex-col md:flex-row justify-between gap-3 shadow-sm"
                >
                  <div className="space-y-1 min-w-0">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="text-xs font-bold text-on-surface">{res.title}</span>
                      {res.service_name && (
                        <span className="text-[10px] font-mono px-1.5 py-0.5 rounded bg-surface-container-high text-secondary">
                          {res.service_name}
                        </span>
                      )}
                      <span className="text-[10px] font-mono text-primary font-bold">
                        {res.file_path || res.external_id}
                      </span>
                    </div>
                    <p className="text-xs text-secondary mt-1 leading-relaxed line-clamp-3">
                      {res.content}
                    </p>
                  </div>
                  <div className="flex-shrink-0 sm:text-right space-y-1">
                    <span className="text-[10px] bg-status-healthy/10 text-status-healthy border border-status-healthy/25 px-2 py-0.5 rounded font-mono font-bold inline-block">
                      RRF: {res.rrf_score.toFixed(4)}
                    </span>
                    <div className="text-[10px] font-mono text-secondary">
                      Vec: {res.vector_similarity.toFixed(3)} · FTS: {res.fts_score.toFixed(3)}
                    </div>
                  </div>
                </div>
              ))}
            </div>
          </div>
        )}

        {hasSearched && !isSearching && !error && results.length === 0 && (
          <div className="mt-6 text-xs text-secondary">
            No matching runbooks found for this organization.
          </div>
        )}
      </div>
    </div>
  );
};

export default RunbookSearch;
