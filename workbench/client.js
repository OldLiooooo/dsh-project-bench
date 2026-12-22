// DSH 软件项目工作台 · Client UI (T3 client-ui, single-file browser bundle)
//
// Registrations (window.__ModuleLoader__ + ctx.slots):
//   main keyed slot            key = 'project-workbench'        -> WorkbenchPanel
//   sidebar.panellist          id  = 'project-workbench'        -> WorkbenchIcon
//   conversation.session.header.utilities  id = 'wb-pm-badge'   -> PMSessionBadge (PM session only)
//   conversation.composer.dock             id = 'wb-pm-summary' -> PMComposerSummary (PM session only)
//   sidebar.session.row.leading            id = 'wb-role-chip'  -> SessionRoleChip (role initial)
//   sidebar.session.row.hover              id = 'wb-project-hover' -> SessionProjectHover
//   sidebar.footer.action                  id = 'wb-project-status' -> SidebarProjectStatus
//
// Data channel (contracts §5/§10): fetch('/project-workbench/api/*', {credentials:'same-origin'})
//   GET  /projects                -> project switcher
//   GET  /snapshot?root=          -> cockpit state
//   GET  /slice?id=&root=         -> slice detail (the panel falls back to the snapshot tree)
//   GET  /doc?id=&version=&root=  -> DB document preview + version list
//   GET  /timeline?root=&after=&limit=&kinds= -> timeline page
//   POST /init     {root}                    -> initialize project
//   POST /decision {root,id,status,rationale,confirmed} -> human decision (irreversible: confirmed=true)
//   POST /pm       {root,dshSessionId}       -> bind the PM session created/opened from the panel
//   EventSource /events?root= ; on 'change' reload the snapshot (no polling).
//
// Styles only use var(--dsw-*) tokens; every class is wb-prefixed; one <style> is injected into
// document.head. Copy comes from ctx.locale.register('workbench', {zh,en}) + the injected t seat.
// No @deepseek-ai/* imports: only require('react') and browser globals.
//
// @workbench:pure-start
// Pure data transforms live between the pure markers and are exported through __pure (test seam).
// They take no React/DOM/ctx dependencies so node self-tests can exercise them directly.
// @workbench:pure-end
window.__ModuleLoader__.load({
  id: '@local/dsh-project-workbench',
  factory(require) {
    'use strict'

    const React = require('react')
    const h = React.createElement
    const Fragment = React.Fragment

    // ---------------------------------------------------------------------------------------------
    // Constants shared by the hub, the pure transforms and the components.
    // ---------------------------------------------------------------------------------------------
    const NS = 'workbench'
    const PANEL_KEY = 'project-workbench'
    const PM_PRESET = 'project-office'
    const PM_ROLE = 'pm'
    const API_BASE = '/project-workbench/api'
    const STYLE_KEY = 'dsh-project-workbench/client.css'
    const MAX_DOC_BLOCK = 4000

    const KNOWN_STATUSES = new Set([
      'active', 'pending', 'open', 'in_progress', 'done', 'completed', 'complete', 'blocked',
      'review', 'draft', 'frozen', 'exported', 'approved', 'rejected', 'ended', 'interrupted',
      'ready', 'waiting', 'degraded', 'unknown', 'archived', 'paused', 'claimed', 'running',
      'failed', 'error', 'risk', 'ok',
    ])

    const STATUS_TONES = {
      active: 'busy', in_progress: 'busy', open: 'busy', ongoing: 'busy', claimed: 'busy', running: 'busy',
      done: 'success', completed: 'success', complete: 'success', approved: 'success', frozen: 'success',
      ready: 'success', exported: 'success', ok: 'success',
      pending: 'warn', review: 'warn', waiting: 'warn', draft: 'warn', paused: 'warn', interrupted: 'warn',
      degraded: 'warn',
      blocked: 'danger', rejected: 'danger', failed: 'danger', error: 'danger', risk: 'danger',
      ended: 'neutral', archived: 'neutral', unknown: 'neutral',
    }

    const EVENT_KINDS = [
      'project/init', 'stage/change', 'slice/create', 'slice/status', 'task/create', 'task/status',
      'session/create', 'session/end', 'doc/create', 'doc/version', 'doc/freeze', 'doc/export',
      'decision/create', 'decision/resolve', 'gate/submit', 'gate/approve', 'gate/reject',
      'evidence/add', 'artifact/add', 'lease/acquire', 'lease/release', 'import/inbox',
      'export/snapshot', 'context/downgrade',
    ]
    const EVENT_KIND_SET = new Set(EVENT_KINDS)

    const EVENT_CATEGORY_LABELS = {
      project: 'event.category.project', stage: 'event.category.stage', slice: 'event.category.slice',
      task: 'event.category.task', session: 'event.category.session', doc: 'event.category.doc',
      decision: 'event.category.decision', gate: 'event.category.gate', evidence: 'event.category.evidence',
      artifact: 'event.category.artifact', lease: 'event.category.lease', import: 'event.category.import',
      export: 'event.category.export', context: 'event.category.context', other: 'event.category.other',
    }
    const EVENT_CATEGORY_ORDER = [
      'project', 'stage', 'slice', 'task', 'session', 'doc', 'decision', 'gate',
      'evidence', 'artifact', 'lease', 'import', 'export', 'context', 'other',
    ]

    const DOC_TYPES = ['prd', 'ux', 'adr', 'design', 'spec', 'report', 'handoff', 'retro']

    const TREE_GROUPS = [
      { key: 'tasks', type: 'task', label: 'tree.section.tasks' },
      { key: 'sessions', type: 'session', label: 'tree.section.sessions' },
      { key: 'documents', type: 'document', label: 'tree.section.documents' },
      { key: 'decisions', type: 'decision', label: 'tree.section.decisions' },
      { key: 'evidence', type: 'evidence', label: 'tree.section.evidence' },
    ]

    // Keep a single destination ID: tree clicks, session focus and navigation use the same route.
    // I3 最终一级入口：消息（默认）/ Bot / 项目 / 交付。旧页 id 保留，深链仍可定位。
    const WORK_AREAS = [
      { label: 'nav.messages', pages: ['messages', 'channels', 'sessions'] },
      { label: 'nav.bots', pages: ['team', 'botmemory', 'schedule'] },
      { label: 'nav.project', pages: ['overview', 'board', 'decisions', 'members', 'documents', 'timeline'] },
      { label: 'nav.delivery', pages: ['control', 'dispatch', 'review'] },
    ]
    const LEGACY_ROUTES = { people: 'messages', records: 'documents', overview: 'overview' }

    const HEALTH_KEYS = {
      ok: 'health.ok', healthy: 'health.ok', good: 'health.ok',
      warn: 'health.warn', warning: 'health.warn', attention: 'health.warn',
      risk: 'health.risk', blocked: 'health.blocked', error: 'health.risk',
      degraded: 'health.degraded', unknown: 'health.unknown',
    }

    const ACTION_KEYS = {
      init: 'panel.init.action', initBusy: 'panel.init.busy',
      enterPM: 'panel.header.enterPM', createPM: 'panel.header.createPM',
      enterPMBusy: 'panel.header.enterPMBusy',
      refresh: 'panel.header.refresh',
    }
    
    // ---------------------------------------------------------------------------------------------
    // Stylesheet: one <style> per document, tokens only. Injected when the factory executes.
    // ---------------------------------------------------------------------------------------------
    const WB_CSS = `
.wb-root{box-sizing:border-box;height:100%;width:100%;min-height:0;display:flex;flex-direction:column;background:var(--dsw-alias-bg-base);color:var(--dsw-alias-label-primary);font:var(--dsw-font-s-14);overflow:hidden;position:relative}
.wb-root *,.wb-root *::before,.wb-root *::after{box-sizing:border-box}
.wb-header{flex:none;display:flex;flex-wrap:wrap;align-items:center;gap:10px;padding:calc(14px + var(--dsh-frame-top-clearance,0px)) 20px 12px;border-bottom:1px solid var(--dsw-alias-border-l1);background:var(--dsw-alias-bg-base)}
.wb-title-block{display:flex;flex-direction:column;gap:2px;min-width:0;flex:1 1 240px}
.wb-title{margin:0;font:var(--dsw-font-m-18);white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.wb-subtitle{font:var(--dsw-font-xxs-12);color:var(--dsw-alias-label-tertiary);white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.wb-controls{display:flex;flex-wrap:wrap;align-items:center;gap:8px}
.wb-btn{display:inline-flex;align-items:center;justify-content:center;gap:6px;min-height:28px;padding:0 10px;border:1px solid var(--dsw-alias-border-l2);border-radius:var(--dsw-radius-md);background:var(--dsw-alias-button-elevated-fill);color:var(--dsw-alias-label-primary);font:var(--dsw-font-xs-13);cursor:pointer;white-space:nowrap}
.wb-btn:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover)}
.wb-btn:focus-visible{outline:var(--dsw-focus-ring-width,2px) solid var(--dsw-focus-ring-color,var(--dsw-alias-state-business-primary));outline-offset:1px}
.wb-btn:disabled{cursor:default;opacity:.55}
.wb-btn[data-variant=primary]{background:var(--dsw-alias-button-primary-fill);color:var(--dsw-alias-label-primary-foreground);border-color:transparent}
.wb-btn[data-variant=primary]:hover:not(:disabled){background:var(--dsw-alias-button-primary-hover)}
.wb-btn[data-variant=danger]{color:var(--dsw-alias-state-error-primary);border-color:var(--dsw-alias-state-error-primary);background:transparent}
.wb-btn[data-variant=danger]:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover-danger)}
.wb-btn[data-variant=ghost]{border-color:transparent;background:transparent}
.wb-btn[data-variant=ghost]:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover)}
.wb-btn[data-size=sm]{min-height:24px;padding:0 8px;font:var(--dsw-font-xxs-12)}
.wb-icb{display:inline-flex;align-items:center;justify-content:center;width:24px;height:24px;padding:0;border:0;border-radius:var(--dsw-radius-sm);background:transparent;color:var(--dsw-alias-label-secondary);cursor:pointer;flex:none}
.wb-icb:hover{background:var(--dsw-alias-interactive-bg-hover);color:var(--dsw-alias-label-primary)}
.wb-icb:focus-visible{outline:var(--dsw-focus-ring-width,2px) solid var(--dsw-focus-ring-color,var(--dsw-alias-state-business-primary));outline-offset:1px}
.wb-select{height:28px;max-width:280px;padding:0 8px;border:1px solid var(--dsw-alias-border-l2);border-radius:var(--dsw-radius-md);background:var(--dsw-alias-bg-layer-2);color:var(--dsw-alias-label-primary);font:var(--dsw-font-xs-13)}
.wb-select:focus-visible{outline:var(--dsw-focus-ring-width,2px) solid var(--dsw-focus-ring-color,var(--dsw-alias-state-business-primary));outline-offset:1px}
.wb-input,.wb-textarea{width:100%;padding:6px 8px;border:1px solid var(--dsw-alias-border-l2);border-radius:var(--dsw-radius-md);background:var(--dsw-alias-bg-layer-2);color:var(--dsw-alias-label-primary);font:var(--dsw-font-xs-13)}
.wb-textarea{min-height:64px;resize:vertical}
.wb-input:focus-visible,.wb-textarea:focus-visible{outline:var(--dsw-focus-ring-width,2px) solid var(--dsw-focus-ring-color,var(--dsw-alias-state-business-primary));outline-offset:1px}
.wb-root{container:workbench / inline-size}
.wb-cockpit{flex:1;min-height:0;display:flex;position:relative}
.wb-tree-pane{flex:0 0 340px;max-width:44%;min-width:240px;display:flex;flex-direction:column;min-height:0;border-right:1px solid var(--dsw-alias-border-l1);background:var(--dsw-alias-bg-base)}
.wb-tree-head{flex:none;display:flex;align-items:center;justify-content:space-between;gap:8px;padding:10px 12px 6px}
.wb-tree-title{font:var(--dsw-font-xs-strong-13);color:var(--dsw-alias-label-secondary)}
.wb-tree-scroll{flex:1;min-height:0;overflow:auto;padding:2px 8px 16px}
.wb-tree-row{display:flex;align-items:center;gap:6px;width:100%;padding:4px 6px;border:0;border-radius:var(--dsw-radius-sm);background:transparent;color:var(--dsw-alias-label-primary);font:var(--dsw-font-xs-13);text-align:left;cursor:pointer}
.wb-tree-row:hover{background:var(--dsw-alias-interactive-bg-hover)}
.wb-tree-row:focus-visible{outline:var(--dsw-focus-ring-width,2px) solid var(--dsw-focus-ring-color,var(--dsw-alias-state-business-primary));outline-offset:-1px}
.wb-tree-row[data-selected=true]{background:var(--dsw-alias-interactive-bg-active)}
.wb-tree-row[data-kind=stage]{font:var(--dsw-font-xs-strong-13)}
.wb-tree-row[data-kind=group]{color:var(--dsw-alias-label-secondary);font:var(--dsw-font-xxs-strong-12)}
.wb-tree-chevron{flex:none;display:inline-flex;align-items:center;justify-content:center;width:16px;height:16px;padding:0;border:0;border-radius:var(--dsw-radius-xs);background:transparent;color:var(--dsw-alias-label-tertiary);cursor:pointer}
.wb-tree-chevron:hover{color:var(--dsw-alias-label-primary);background:var(--dsw-alias-interactive-bg-hover)}
.wb-tree-label{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.wb-tree-meta{display:inline-flex;align-items:center;gap:4px;flex:none}
.wb-tree-count{font:var(--dsw-font-xxs-12);color:var(--dsw-alias-label-tertiary);min-width:14px;text-align:right}
.wb-tree-footer{flex:none;display:flex;gap:6px;flex-wrap:wrap;padding:8px 12px 12px;border-top:1px solid var(--dsw-alias-border-l1)}
.wb-detail{flex:1;min-width:0;min-height:0;display:flex;flex-direction:column;container:detail / inline-size}
.wb-navigation{flex:none;border-bottom:1px solid var(--dsw-alias-border-l1)}
.wb-areas,.wb-pages{display:flex;align-items:center;flex-wrap:wrap;gap:4px;padding:10px 18px 0}
.wb-pages{padding-top:4px;column-gap:10px}
.wb-navigation button{display:inline-flex;align-items:center;justify-content:center;gap:5px;min-height:30px;padding:0 14px;border:0;border-radius:var(--dsw-radius-md);background:transparent;color:var(--dsw-alias-label-secondary);font:var(--dsw-font-xs-13);cursor:pointer}
.wb-navigation button:hover,.wb-navigation [aria-expanded=true]{background:var(--dsw-alias-interactive-bg-hover);color:var(--dsw-alias-label-primary)}
.wb-navigation .wb-area[aria-pressed=true]{background:var(--dsw-alias-bg-layer-2);color:var(--dsw-alias-label-primary);font:var(--dsw-font-xs-strong-13);box-shadow:inset 0 0 0 1px var(--dsw-alias-border-l1)}
.wb-navigation .wb-tree-switch{margin-left:auto;padding:0 8px;font:var(--dsw-font-xxs-12)}
.wb-navigation .wb-page{min-height:34px;padding:0 6px;border-bottom:2px solid transparent;border-radius:0}
.wb-navigation .wb-page[aria-current=page]{border-color:var(--dsw-alias-state-business-primary);color:var(--dsw-alias-label-primary);font:var(--dsw-font-xs-strong-13)}
.wb-navigation button:focus-visible,.wb-root summary:focus-visible{outline:var(--dsw-focus-ring-width,2px) solid var(--dsw-focus-ring-color,var(--dsw-alias-state-business-primary));outline-offset:-2px}
.wb-tab-count{display:inline-flex;align-items:center;justify-content:center;min-width:16px;height:16px;padding:0 4px;border-radius:999px;background:var(--dsw-alias-state-warn-primary);color:var(--dsw-alias-label-primary-foreground);font:var(--dsw-font-xxxs-strong-11)}
.wb-detail-scroll{flex:1;min-height:0;overflow:auto;padding:14px 18px 40px}
.wb-stack{display:flex;flex-direction:column;gap:12px}
.wb-columns{display:grid;grid-template-columns:minmax(160px,1fr) minmax(0,2fr);gap:12px;align-items:start}
.wb-column{display:flex;flex-direction:column;gap:6px;min-width:0}
.wb-row{display:flex;flex-wrap:wrap;gap:8px;align-items:center}
.wb-card{border:1px solid var(--dsw-alias-border-l1);border-radius:var(--dsw-radius-lg);background:var(--dsw-alias-bg-layer-1);padding:12px 14px}
.wb-card-head{display:flex;align-items:flex-start;justify-content:space-between;gap:10px;margin-bottom:8px}
.wb-card-title{margin:0;font:var(--dsw-font-s-strong-14)}
.wb-card-sub{margin:2px 0 0;color:var(--dsw-alias-label-tertiary);font:var(--dsw-font-xxs-12)}
.wb-card-actions{display:flex;gap:6px;flex-wrap:wrap;flex:none}
.wb-muted{color:var(--dsw-alias-label-tertiary)}
.wb-secondary{color:var(--dsw-alias-label-secondary)}
.wb-mono{font-family:var(--dsw-font-mono,monospace);font-size:12px;overflow-wrap:anywhere}
.wb-badge{display:inline-flex;align-items:center;gap:4px;padding:1px 7px;border:1px solid var(--dsw-alias-border-l2);border-radius:999px;background:var(--dsw-alias-bg-layer-2);color:var(--dsw-alias-label-secondary);font:var(--dsw-font-xxs-12);white-space:nowrap;max-width:100%}
.wb-badge[data-tone=busy]{color:var(--dsw-alias-state-business-primary);border-color:var(--dsw-alias-state-business-primary)}
.wb-badge[data-tone=success]{color:var(--dsw-alias-state-success-primary);border-color:var(--dsw-alias-state-success-secondary)}
.wb-badge[data-tone=warn]{color:var(--dsw-alias-state-warn-label);border-color:var(--dsw-alias-state-warn-secondary);background:var(--dsw-alias-state-warn-tertiary)}
.wb-badge[data-tone=danger]{color:var(--dsw-alias-state-error-primary);border-color:var(--dsw-alias-state-error-secondary)}
.wb-dot{flex:none;width:6px;height:6px;border-radius:50%;background:currentColor}
.wb-badges{display:inline-flex;align-items:center;gap:4px;flex-wrap:wrap;min-width:0}
.wb-badge-label{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.wb-counts{display:grid;grid-template-columns:repeat(auto-fit,minmax(104px,1fr));gap:8px;margin:4px 0 0}
.wb-count{border:1px solid var(--dsw-alias-border-l1);border-radius:var(--dsw-radius-md);padding:8px 10px;background:var(--dsw-alias-bg-layer-2)}
.wb-count-value{font:var(--dsw-font-l-20);line-height:1.2}
.wb-count-label{font:var(--dsw-font-xxs-12);color:var(--dsw-alias-label-tertiary)}
.wb-kv{display:grid;grid-template-columns:minmax(72px,120px) 1fr;gap:4px 10px;margin:0;font:var(--dsw-font-xs-13)}
.wb-kv dt{color:var(--dsw-alias-label-tertiary);white-space:nowrap}
.wb-kv dd{margin:0;min-width:0;overflow-wrap:anywhere;white-space:pre-wrap}
.wb-list{list-style:none;margin:0;padding:0;display:flex;flex-direction:column;gap:2px}
.wb-list-row{display:flex;align-items:center;gap:8px;min-width:0;padding:6px 8px;border:0;background:transparent;color:var(--dsw-alias-label-primary);border-radius:var(--dsw-radius-sm);text-align:left;font:var(--dsw-font-xs-13);cursor:pointer;width:100%}
.wb-list-row[data-active=true]{background:var(--dsw-alias-interactive-bg-hover);color:var(--dsw-alias-label-primary)}
.wb-list-row:hover{background:var(--dsw-alias-interactive-bg-hover)}
.wb-list-main{flex:1;min-width:0;display:flex;flex-direction:column;gap:1px;text-align:left}
.wb-list-title{font:var(--dsw-font-xs-13);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.wb-list-sub{font:var(--dsw-font-xxs-12);color:var(--dsw-alias-label-tertiary);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.wb-list-actions{display:flex;align-items:center;gap:4px;flex:none}
.wb-linkrow{display:flex;align-items:center;gap:8px;width:100%;padding:6px 8px;border:0;border-radius:var(--dsw-radius-sm);background:transparent;color:var(--dsw-alias-label-primary);font:var(--dsw-font-xs-13);text-align:left;cursor:pointer}
.wb-linkrow:hover{background:var(--dsw-alias-interactive-bg-hover)}
.wb-linkrow:focus-visible{outline:var(--dsw-focus-ring-width,2px) solid var(--dsw-focus-ring-color,var(--dsw-alias-state-business-primary));outline-offset:-1px}
.wb-sep{height:1px;background:var(--dsw-alias-border-l1);margin:4px 0;border:0}
.wb-section-title{margin:0 0 6px;font:var(--dsw-font-xxs-strong-12);color:var(--dsw-alias-label-tertiary);letter-spacing:.04em}
.wb-stage-row{display:flex;align-items:center;gap:8px;padding:5px 6px;border-radius:var(--dsw-radius-sm)}
.wb-stage-row:hover{background:var(--dsw-alias-interactive-bg-hover)}
.wb-stage-key{font:var(--dsw-font-xxs-strong-12);color:var(--dsw-alias-label-tertiary);width:26px;flex:none}
.wb-stage-name{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.wb-events{list-style:none;margin:0;padding:0;display:flex;flex-direction:column;gap:2px}
.wb-event{display:flex;gap:8px;align-items:flex-start;padding:6px 8px;border-radius:var(--dsw-radius-sm)}
.wb-event:hover{background:var(--dsw-alias-interactive-bg-hover)}
.wb-event-time{flex:none;width:104px;color:var(--dsw-alias-label-tertiary);font:var(--dsw-font-xxs-12);padding-top:2px}
.wb-event-body{flex:1;min-width:0;display:flex;flex-direction:column;gap:2px}
.wb-event-main{display:flex;gap:6px;align-items:center;flex-wrap:wrap;font:var(--dsw-font-xs-13)}
.wb-event-detail{color:var(--dsw-alias-label-secondary);font:var(--dsw-font-xxs-12);overflow-wrap:anywhere}
.wb-event-raw{margin:2px 0 0;padding:6px 8px;background:var(--dsw-alias-bg-layer-2);border-radius:var(--dsw-radius-sm);font-family:var(--dsw-font-mono,monospace);font-size:11px;white-space:pre-wrap;overflow-wrap:anywhere;max-height:180px;overflow:auto}
.wb-empty{display:flex;flex-direction:column;align-items:center;justify-content:center;gap:8px;padding:36px 16px;text-align:center;color:var(--dsw-alias-label-tertiary)}
.wb-empty-title{margin:0;font:var(--dsw-font-s-strong-14);color:var(--dsw-alias-label-secondary)}
.wb-loading{display:flex;align-items:center;gap:8px;padding:14px 4px;color:var(--dsw-alias-label-tertiary);font:var(--dsw-font-xs-13)}
.wb-spinner{width:14px;height:14px;border:2px solid var(--dsw-alias-border-l2);border-top-color:var(--dsw-alias-label-secondary);border-radius:50%;animation:wb-spin .8s linear infinite;flex:none}
@keyframes wb-spin{to{transform:rotate(360deg)}}
@media (prefers-reduced-motion:reduce){.wb-spinner{animation:none;border-top-color:var(--dsw-alias-label-tertiary)}}
.wb-banner{display:flex;align-items:center;gap:8px;flex-wrap:wrap;padding:8px 10px;border-radius:var(--dsw-radius-md);border:1px solid var(--dsw-alias-border-l2);background:var(--dsw-alias-bg-layer-2);color:var(--dsw-alias-label-secondary);font:var(--dsw-font-xs-13)}
.wb-banner[data-tone=error]{border-color:var(--dsw-alias-state-error-secondary);color:var(--dsw-alias-state-error-primary)}
.wb-banner[data-tone=warn]{border-color:var(--dsw-alias-state-warn-secondary);background:var(--dsw-alias-state-warn-tertiary);color:var(--dsw-alias-state-warn-label)}
.wb-banner-grow{flex:1;min-width:120px}
.wb-init{max-width:640px;margin:48px auto;display:flex;flex-direction:column;gap:12px}
.wb-init-icon{display:flex;align-items:center;justify-content:center;width:44px;height:44px;border-radius:var(--dsw-radius-lg);background:var(--dsw-alias-bg-layer-2);color:var(--dsw-alias-state-business-primary)}
.wb-init h2{margin:0;font:var(--dsw-font-l-20)}
.wb-init p{margin:0;color:var(--dsw-alias-label-secondary);font:var(--dsw-font-xs-13)}
.wb-doc-layout{display:flex;gap:14px;align-items:flex-start;min-height:0}
.wb-doc-list{flex:0 0 300px;max-width:38%;display:flex;flex-direction:column;gap:2px}
.wb-doc-preview{flex:1;min-width:0;border:1px solid var(--dsw-alias-border-l1);border-radius:var(--dsw-radius-lg);background:var(--dsw-alias-bg-document-preview,var(--dsw-alias-bg-layer-1));padding:14px 16px}
.wb-doc-header{display:flex;flex-wrap:wrap;align-items:flex-start;gap:8px;justify-content:space-between;margin-bottom:6px}
.wb-doc-meta{display:flex;flex-wrap:wrap;gap:8px;align-items:center;color:var(--dsw-alias-label-tertiary);font:var(--dsw-font-xxs-12);margin-bottom:10px}
.wb-doc-body{border-top:1px solid var(--dsw-alias-border-l1);padding-top:12px;display:flex;flex-direction:column;gap:8px;font:var(--dsw-font-markdown-base);color:var(--dsw-alias-label-document-preview,var(--dsw-alias-label-primary))}
.wb-doc-block{margin:0;white-space:pre-wrap;overflow-wrap:anywhere}
.wb-doc-block[data-type=h1]{font:var(--dsw-font-markdown-h1)}
.wb-doc-block[data-type=h2]{font:var(--dsw-font-markdown-h2)}
.wb-doc-block[data-type=h3]{font:var(--dsw-font-markdown-h3)}
.wb-doc-block[data-type=li]{padding-left:16px;position:relative}
.wb-doc-block[data-type=li]::before{content:"\\2022";position:absolute;left:4px;color:var(--dsw-alias-label-tertiary)}
.wb-doc-block[data-type=quote]{padding:4px 10px;border-left:3px solid var(--dsw-alias-border-l3);color:var(--dsw-alias-label-secondary)}
.wb-doc-block[data-type=code]{font:var(--dsw-font-markdown-code-block);background:var(--dsw-alias-markdown-code-block);border-radius:var(--dsw-radius-md);padding:10px 12px;overflow:auto;max-height:420px;white-space:pre}
.wb-doc-block[data-type=hr]{height:1px;background:var(--dsw-alias-border-l1)}
.wb-doc-filter{display:flex;align-items:center;gap:6px;flex-wrap:wrap;margin-bottom:8px}
.wb-decision{display:flex;flex-direction:column;gap:8px;border:1px solid var(--dsw-alias-border-l2);border-radius:var(--dsw-radius-lg);background:var(--dsw-alias-bg-layer-1);padding:12px 14px}
.wb-board{display:grid;grid-template-columns:repeat(auto-fit,minmax(180px,1fr));gap:10px;align-items:start}
.wb-board-col{display:flex;flex-direction:column;gap:6px;min-width:0;padding:8px;border:1px solid var(--dsw-alias-border-l1);border-radius:var(--dsw-radius-lg);background:var(--dsw-alias-bg-layer-1)}
.wb-board-col[data-tone=good]{border-color:var(--dsw-alias-state-business-primary)}
.wb-board-col[data-tone=warn]{border-color:var(--dsw-alias-state-warn-secondary)}
.wb-board-col[data-tone=bad]{border-color:var(--dsw-alias-state-error-primary)}
.wb-board-col-head{display:flex;align-items:baseline;justify-content:space-between;gap:6px}
.wb-board-col-title{font:var(--dsw-font-xs-strong-13,var(--dsw-font-xs-13));color:var(--dsw-alias-label-secondary);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.wb-board-col-count{flex:none;font:var(--dsw-font-xxs-12);color:var(--dsw-alias-label-tertiary);padding:0 6px;border-radius:var(--dsw-radius-full,999px);background:var(--dsw-alias-bg-layer-2)}
.wb-board-cards{list-style:none;margin:0;padding:0;display:flex;flex-direction:column;gap:4px}
.wb-board-card{display:flex;flex-direction:column;gap:2px;width:100%;text-align:left;padding:6px 8px;border:1px solid var(--dsw-alias-border-l1);border-radius:var(--dsw-radius-md);background:var(--dsw-alias-bg-base);color:var(--dsw-alias-label-primary);font:var(--dsw-font-xs-13);cursor:pointer}
.wb-board-card:hover{background:var(--dsw-alias-interactive-bg-hover)}
.wb-board-card:focus-visible{outline:var(--dsw-focus-ring-width,2px) solid var(--dsw-focus-ring-color,var(--dsw-alias-state-business-primary));outline-offset:1px}
.wb-board-card-title{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.wb-board-card-meta{font:var(--dsw-font-xxs-12);color:var(--dsw-alias-label-tertiary);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.wb-board-empty{margin:0;padding:8px 0;text-align:center;font:var(--dsw-font-xxs-12);color:var(--dsw-alias-label-tertiary)}
.wb-banner-warn{border-color:var(--dsw-alias-state-warn-secondary)}
.wb-progress{display:flex;flex-direction:column;gap:8px;margin:4px 0 0}
.wb-progress-head{display:flex;align-items:baseline;gap:8px;flex-wrap:wrap}
.wb-progress-label{font:var(--dsw-font-xs-13);color:var(--dsw-alias-label-secondary)}
.wb-progress-value{font:var(--dsw-font-m-18);color:var(--dsw-alias-label-primary)}
.wb-progress-sub{font:var(--dsw-font-xxs-12);color:var(--dsw-alias-label-tertiary)}
.wb-progress-bar{height:8px;border-radius:var(--dsw-radius-full,999px);background:var(--dsw-alias-bg-layer-2);overflow:hidden}
.wb-progress-fill{display:block;height:100%;background:var(--dsw-alias-state-business-primary);transition:width .2s ease}
.wb-progress-warn{margin:0;font:var(--dsw-font-xxs-12);color:var(--dsw-alias-state-warn-secondary)}
.wb-decision[data-irreversible=true]{border-color:var(--dsw-alias-state-warn-secondary)}
.wb-decision-title{display:flex;align-items:flex-start;gap:8px;flex-wrap:wrap;font:var(--dsw-font-s-strong-14)}
.wb-decision-question{margin:0;color:var(--dsw-alias-label-secondary);font:var(--dsw-font-xs-13);white-space:pre-wrap;overflow-wrap:anywhere}
.wb-options{list-style:none;margin:0;padding:0;display:flex;flex-direction:column;gap:4px}
.wb-option{display:flex;gap:8px;align-items:flex-start;padding:6px 8px;border-radius:var(--dsw-radius-sm);background:var(--dsw-alias-bg-layer-2);font:var(--dsw-font-xs-13)}
.wb-option[data-recommended=true]{border:1px solid var(--dsw-alias-state-business-primary);background:var(--dsw-alias-interactive-bg-active)}
.wb-option-value{flex:none;font:var(--dsw-font-xxs-strong-12);color:var(--dsw-alias-label-tertiary);min-width:20px}
.wb-option-body{flex:1;min-width:0;display:flex;flex-direction:column;gap:1px}
.wb-warnbox{display:flex;gap:8px;align-items:flex-start;padding:8px 10px;border-radius:var(--dsw-radius-md);background:var(--dsw-alias-state-warn-tertiary);color:var(--dsw-alias-state-warn-label);font:var(--dsw-font-xxs-12)}
.wb-warnbox .wb-dot{margin-top:5px}
.wb-overlay{position:fixed;inset:0;z-index:60;display:flex;align-items:flex-start;justify-content:center;padding:calc(48px + var(--dsh-frame-top-clearance,0px)) 16px 16px;background:var(--dsw-alias-bg-mask-1,rgba(0,0,0,.32));overflow:auto}
.wb-modal{width:min(560px,100%);background:var(--dsw-alias-bg-overlay,var(--dsw-alias-bg-layer-1));border:1px solid var(--dsw-alias-border-l2);border-radius:var(--dsw-radius-panel);box-shadow:var(--dsw-elevation-prominent);padding:16px}
.wb-modal-title{margin:0 0 6px;font:var(--dsw-font-m-18)}
.wb-modal-desc{margin:0 0 10px;color:var(--dsw-alias-label-secondary);font:var(--dsw-font-xs-13);white-space:pre-wrap}
.wb-modal-body{display:flex;flex-direction:column;gap:10px}
.wb-modal-footer{display:flex;justify-content:flex-end;gap:8px;margin-top:14px;flex-wrap:wrap}
.wb-field{display:flex;flex-direction:column;gap:4px}
.wb-field-label{font:var(--dsw-font-xxs-strong-12);color:var(--dsw-alias-label-secondary)}
.wb-check{display:flex;align-items:flex-start;gap:8px;font:var(--dsw-font-xs-13);color:var(--dsw-alias-label-primary);cursor:pointer}
.wb-check input{margin:2px 0 0}
.wb-notice{padding:8px 10px;border-radius:var(--dsw-radius-md);font:var(--dsw-font-xs-13)}
.wb-notice[data-tone=ok]{background:var(--dsw-alias-state-success-secondary);color:var(--dsw-alias-label-primary)}
.wb-notice[data-tone=error]{background:var(--dsw-alias-state-warn-tertiary);color:var(--dsw-alias-state-error-primary)}
.wb-filters{display:flex;flex-wrap:wrap;align-items:center;gap:8px;margin-bottom:10px}
.wb-filter{display:flex;align-items:center;gap:4px;font:var(--dsw-font-xxs-12);color:var(--dsw-alias-label-tertiary)}
.wb-timeline-count{font:var(--dsw-font-xxs-12);color:var(--dsw-alias-label-tertiary);margin-bottom:6px}
.wb-sr-only{position:absolute;width:1px;height:1px;padding:0;margin:-1px;overflow:hidden;clip:rect(0,0,0,0);white-space:nowrap;border:0}
.wb-pm-badge{display:inline-flex;align-items:center;gap:6px;min-width:0;max-width:100%}
.wb-pm-badge .wb-badge{max-width:160px;overflow:hidden}
.wb-pm-slice{max-width:140px}
@media (width<=900px){.wb-pm-slice{display:none}}
.wb-dock-summary{display:inline-flex;align-items:center;gap:6px;max-width:min(520px,60vw);padding:2px 8px;border:1px solid var(--dsw-alias-border-l1);border-radius:var(--dsw-radius-lg);background:var(--dsw-alias-bg-layer-2);color:var(--dsw-alias-label-tertiary);font:var(--dsw-font-xxs-12);cursor:pointer}
.wb-dock-summary:hover{background:var(--dsw-alias-interactive-bg-hover);color:var(--dsw-alias-label-secondary)}
.wb-dock-summary:focus-visible{outline:var(--dsw-focus-ring-width,2px) solid var(--dsw-focus-ring-color,var(--dsw-alias-state-business-primary));outline-offset:1px}
.wb-dock-text{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
/* ADR-0005：PM 轮换按钮。默认低调，压力到 70% 变琥珀、85% 变红 —— 用户不需要自己盯 token 数。 */
.wb-dock-row{display:inline-flex;align-items:center;gap:6px;min-width:0;max-width:100%}
/* 2026-12-10：会话速率芯片（模型 + RPM/TPM）。窄屏只留前两个，靠 CSS 截断而不是靠 JS 猜宽度。 */
.wb-dock-chip{display:inline-flex;align-items:center;gap:4px;flex:none;max-width:180px;padding:1px 6px;border:1px solid var(--dsw-alias-border-l1);border-radius:var(--dsw-radius-sm);color:var(--dsw-alias-label-secondary);font:var(--dsw-font-xxxs-strong-11);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.wb-dock-chip-rate{color:var(--dsw-alias-label-tertiary);font:var(--dsw-font-xxxs-strong-11)}
/* 渠道接近/超过配置上限时的颜色：warn = ≥80%，error = 已超。没有配置上限就永远 neutral。 */
.wb-dock-chip[data-tone=warn]{border-color:var(--dsw-alias-state-warning-primary,var(--dsw-alias-border-l2));color:var(--dsw-alias-state-warning-primary,var(--dsw-alias-label-secondary))}
.wb-dock-chip[data-tone=error]{border-color:var(--dsw-alias-state-error-primary,var(--dsw-alias-border-l2));color:var(--dsw-alias-state-error-primary,var(--dsw-alias-label-secondary))}
@media (width<=1280px){.wb-dock-chip:nth-of-type(n+3){display:none}}
.wb-dock-rotate{display:inline-flex;align-items:center;gap:4px;flex:none;padding:2px 8px;border:1px solid var(--dsw-alias-border-l1);border-radius:var(--dsw-radius-lg);background:var(--dsw-alias-bg-layer-2);color:var(--dsw-alias-label-tertiary);font:var(--dsw-font-xxs-12);cursor:pointer}
.wb-dock-rotate:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover);color:var(--dsw-alias-label-secondary)}
.wb-dock-rotate:focus-visible{outline:var(--dsw-focus-ring-width,2px) solid var(--dsw-focus-ring-color,var(--dsw-alias-state-business-primary));outline-offset:1px}
.wb-dock-rotate:disabled{opacity:.6;cursor:progress}
.wb-dock-rotate.is-warn{border-color:var(--dsw-alias-state-warning-primary,var(--dsw-alias-border-l2));color:var(--dsw-alias-state-warning-primary,var(--dsw-alias-label-secondary))}
.wb-dock-rotate.is-critical{border-color:var(--dsw-alias-state-error-primary,var(--dsw-alias-border-l2));color:var(--dsw-alias-state-error-primary,var(--dsw-alias-label-secondary));font-weight:600}
.wb-dock-error{font:var(--dsw-font-xxs-12);color:var(--dsw-alias-state-error-primary,inherit);overflow:hidden;text-overflow:ellipsis;white-space:nowrap;max-width:240px}
/* ADR-0007：项目指令卡片 */
.wb-note-form{display:flex;gap:6px;align-items:center;margin-bottom:8px;flex-wrap:wrap}
.wb-note-kind{flex:none;padding:3px 6px;border:1px solid var(--dsw-alias-border-l1);border-radius:var(--dsw-radius-md);background:var(--dsw-alias-bg-layer-2);color:var(--dsw-alias-label-secondary);font:var(--dsw-font-xxs-12)}
.wb-note-input{flex:1 1 220px;min-width:140px;padding:3px 8px;border:1px solid var(--dsw-alias-border-l1);border-radius:var(--dsw-radius-md);background:var(--dsw-alias-bg-layer-2);color:var(--dsw-alias-label-primary);font:var(--dsw-font-xxs-12)}
.wb-note-list{list-style:none;margin:0;padding:0;display:flex;flex-direction:column;gap:4px}
.wb-note-row{display:flex;gap:8px;align-items:center;min-width:0;padding:3px 0}
.wb-note-badge{flex:none;padding:1px 6px;border-radius:var(--dsw-radius-sm);border:1px solid var(--dsw-alias-border-l2);font:var(--dsw-font-xxxs-strong-11);color:var(--dsw-alias-label-secondary)}
.wb-note-badge[data-kind=veto]{border-color:var(--dsw-alias-state-error-primary,var(--dsw-alias-border-l2));color:var(--dsw-alias-state-error-primary,var(--dsw-alias-label-secondary))}
.wb-note-badge[data-kind=directive]{border-color:var(--dsw-alias-state-business-primary,var(--dsw-alias-border-l2));color:var(--dsw-alias-state-business-primary,var(--dsw-alias-label-secondary))}
.wb-note-text{flex:1 1 auto;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font:var(--dsw-font-xxs-12);color:var(--dsw-alias-label-primary)}
.wb-note-error{margin:4px 0;font:var(--dsw-font-xxs-12);color:var(--dsw-alias-state-error-primary,inherit)}
.wb-note-foot{margin:8px 0 0}
.wb-role-chip{display:inline-flex;align-items:center;justify-content:center;width:16px;height:16px;border-radius:var(--dsw-radius-xs);border:1px solid var(--dsw-alias-border-l2);background:var(--dsw-alias-bg-layer-2);color:var(--dsw-alias-label-secondary);font:var(--dsw-font-xxxs-strong-11);line-height:1;flex:none}
.wb-role-chip[data-tone=pm]{border-color:var(--dsw-alias-state-business-primary);color:var(--dsw-alias-state-business-primary)}
.wb-hover-project{display:flex;flex-direction:column;gap:2px;margin:2px 0}
.wb-hover-project-row{display:flex;gap:6px;align-items:baseline;font:var(--dsw-font-xxs-12);color:var(--dsw-alias-label-secondary);min-width:0}
.wb-hover-project-key{flex:none;color:var(--dsw-alias-label-tertiary)}
.wb-hover-project-value{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.wb-hover-project[data-tone=warn] .wb-hover-project-value{color:var(--dsw-alias-state-warn-label)}
.wb-sidebar-status{display:inline-flex;align-items:center;gap:6px;max-width:100%;padding:4px 8px;border:1px solid var(--dsw-alias-border-l1);border-radius:var(--dsw-radius-md);background:var(--dsw-alias-bg-layer-2);color:var(--dsw-alias-label-secondary);font:var(--dsw-font-xxs-12);cursor:pointer;text-align:left}
.wb-sidebar-status:hover{background:var(--dsw-alias-interactive-bg-hover);color:var(--dsw-alias-label-primary)}
.wb-sidebar-status:focus-visible{outline:var(--dsw-focus-ring-width,2px) solid var(--dsw-focus-ring-color,var(--dsw-alias-state-business-primary));outline-offset:1px}
.wb-sidebar-status-text{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.wb-option-pick{display:inline-flex;align-items:center;justify-content:center;width:22px;height:22px;padding:0;border:1px solid var(--dsw-alias-border-l2);border-radius:50%;background:transparent;color:var(--dsw-alias-label-secondary);font:var(--dsw-font-xs-13);cursor:pointer;flex:none}
.wb-option[data-chosen=true] .wb-option-pick{border-color:var(--dsw-alias-state-business-primary);background:var(--dsw-alias-state-business-primary);color:var(--dsw-alias-bg-base)}
.wb-option-label{padding:0;border:0;background:transparent;color:inherit;font:inherit;text-align:left;cursor:pointer}
.wb-option-label:hover{text-decoration:underline}
.wb-decision-target{display:flex;gap:6px;align-items:baseline;flex-wrap:wrap;margin:6px 0 2px;padding:6px 8px;border-radius:var(--dsw-radius-sm);background:var(--dsw-alias-bg-layer-2);font:var(--dsw-font-xxs-12);color:var(--dsw-alias-label-secondary)}
.wb-decision-target-label{flex:none;color:var(--dsw-alias-label-tertiary)}
.wb-decision-target-value{color:var(--dsw-alias-label-primary)}
.wb-slice-mark{display:inline-flex;align-items:center;justify-content:center;color:var(--dsw-alias-label-tertiary);flex:none}
.wb-row-btn{display:inline-flex;align-items:center;justify-content:center;width:20px;height:20px;padding:0;border:0;border-radius:var(--dsw-radius-sm);background:transparent;color:var(--dsw-alias-label-tertiary);cursor:pointer;flex:none}
.wb-row-btn:hover{background:var(--dsw-alias-interactive-bg-hover);color:var(--dsw-alias-label-primary)}
.wb-row-btn:focus-visible{outline:var(--dsw-focus-ring-width,2px) solid var(--dsw-focus-ring-color,var(--dsw-alias-state-business-primary));outline-offset:-1px}
.wb-menu-item{display:flex;align-items:center;gap:8px;width:100%;padding:6px 10px;border:0;border-radius:var(--dsw-radius-sm);background:transparent;color:var(--dsw-alias-label-primary);font:var(--dsw-font-xs-13);text-align:left;cursor:pointer}
.wb-menu-item:hover{background:var(--dsw-alias-interactive-bg-hover)}
.wb-menu-item:focus-visible{outline:var(--dsw-focus-ring-width,2px) solid var(--dsw-focus-ring-color,var(--dsw-alias-state-business-primary));outline-offset:-1px}
.wb-home,.wb-work{width:100%;max-width:1080px;margin:0 auto;overflow-wrap:anywhere;font:var(--dsw-font-xs-13)}
.wb-home>.wb-progress{padding:4px 0 20px;gap:10px}
.wb-home .wb-progress-value{font:var(--dsw-font-l-20);font-variant-numeric:tabular-nums}
.wb-home .wb-progress-sub{margin-left:auto}
.wb-home .wb-progress-bar{height:6px}
.wb-home .wb-recent{font:var(--dsw-font-xs-13);min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.wb-home>.wb-card,.wb-home>.wb-inbox,.wb-home>.wb-counts{padding:16px 0;border:0;border-radius:0;background:none}
.wb-home>.wb-card,.wb-home>.wb-inbox,.wb-home>.wb-fold{border-top:1px solid var(--dsw-alias-border-l1)}
.wb-inbox{display:grid;grid-template-columns:minmax(0,1fr);gap:8px}
.wb-inbox .wb-linkrow{padding:8px 4px;gap:10px}
.wb-inbox .wb-secondary{font:var(--dsw-font-xxs-12)}
.wb-inbox .wb-list-sub{margin-top:2px}
.wb-fold,.wb-unit{min-width:0}
.wb-fold>summary,.wb-unit>summary{cursor:pointer;color:var(--dsw-alias-label-secondary);padding:10px 2px;font:var(--dsw-font-xs-strong-13)}
.wb-fold>summary::marker,.wb-unit>summary::marker{color:var(--dsw-alias-label-tertiary)}
.wb-fold>summary:hover,.wb-unit>summary:hover,.wb-fold[open]>summary{color:var(--dsw-alias-state-business-primary)}
.wb-fold[open],.wb-unit[open]{padding-bottom:12px}
.wb-home>.wb-fold>.wb-card{padding:4px 0;border:0;background:none}
.wb-work h4{margin:0 0 8px;font:var(--dsw-font-s-strong-14)}
.wb-work>section+section,.wb-unit{border-top:1px solid var(--dsw-alias-border-l1)}
.wb-work>section+section{padding-top:16px}
.wb-work .wb-row+.wb-row,.wb-work .wb-unit>.wb-row{margin-top:8px}
.wb-work .wb-input{width:auto;flex:1 1 150px;min-width:0;max-width:100%}
.wb-work .wb-select,.wb-header .wb-filter,.wb-header .wb-controls,.wb-header .wb-select{min-width:0;max-width:100%}
.wb-header .wb-select{max-width:min(100%,240px)}
.wb-work .wb-list-row{flex-wrap:wrap;cursor:default;padding:8px 4px}
.wb-work .wb-list-row>span:first-child,.wb-message>div{flex:1 1 140px;min-width:0}
.wb-work .wb-list-row:hover{background:none}
.wb-work .wb-fold>summary{color:var(--dsw-alias-state-business-primary);font:var(--dsw-font-xs-13)}
.wb-unit>summary{color:var(--dsw-alias-label-primary)}
.wb-unit>summary .wb-unit-line{display:inline-flex;width:calc(100% - 20px);vertical-align:middle;gap:8px;align-items:center;justify-content:space-between}
.wb-unit-line strong{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.wb-unit-line .wb-badge{flex:none;max-width:60%}
.wb-work .wb-count,.wb-home .wb-count{background:none;border:0;border-radius:0;padding:0 10px;border-left:2px solid var(--dsw-alias-border-l2)}
.wb-work .wb-count:first-child,.wb-home .wb-count:first-child{border-color:var(--dsw-alias-state-business-primary)}
.wb-chat{display:grid;grid-template-columns:minmax(165px,23%) minmax(0,1fr);gap:18px}
.wb-directory{min-width:0;padding-right:14px;border-right:1px solid var(--dsw-alias-border-l1)}
.wb-directory .wb-list-row{padding:1px 0}
.wb-directory .wb-btn[data-active]{width:100%;justify-content:space-between;border:0;background:transparent;min-height:32px;font:var(--dsw-font-xs-13)}
.wb-directory .wb-btn[data-active=true]{background:var(--dsw-alias-bg-layer-2);color:var(--dsw-alias-state-business-primary)}
.wb-directory .wb-btn[data-active] span:first-child{overflow:hidden;text-overflow:ellipsis}
.wb-directory .wb-btn[data-active] .wb-muted{font:var(--dsw-font-xxs-12)}
.wb-conversation{min-width:0;display:flex;flex-direction:column;gap:10px}
.wb-history{border-block:1px solid var(--dsw-alias-border-l1);max-height:48vh;min-height:100px;overflow:auto;padding:10px 0}
.wb-history>.wb-muted,.wb-message .wb-muted{font:var(--dsw-font-xxs-12)}
.wb-message{align-items:flex-start}
.wb-message-body{white-space:pre-wrap;line-height:1.55;margin-top:4px}
.wb-quote{margin:5px 0;padding:4px 8px;border-left:2px solid var(--dsw-alias-border-l2);color:var(--dsw-alias-label-secondary);font:var(--dsw-font-xxs-12)}
.wb-panel-glyph{position:relative;display:inline-flex;align-items:center;justify-content:center}
.wb-glyph-badge{position:absolute;top:-1px;right:-2px;width:6px;height:6px;border-radius:50%;background:var(--dsw-alias-state-warn-primary,var(--dsw-alias-state-business-primary));box-shadow:0 0 0 1.5px var(--dsw-specific-sidebar-fill,var(--dsw-alias-bg-base))}
@media (width<=1100px){.wb-tree-pane{flex-basis:280px}.wb-doc-layout{flex-direction:column}.wb-doc-list{flex:1 1 auto;max-width:none;width:100%}.wb-doc-preview{width:100%}}
@container workbench (max-width:720px){
  .wb-header{gap:6px;padding:calc(10px + var(--dsh-frame-top-clearance,0px)) 12px 8px}
  .wb-header .wb-title-block{flex-basis:140px}
  .wb-header .wb-controls{gap:6px}
  .wb-areas,.wb-pages{padding-inline:10px;column-gap:2px}
  .wb-areas{padding-top:6px}
  .wb-navigation button{padding-inline:9px}
  .wb-navigation .wb-tree-switch span{display:none}
  .wb-tree-pane{flex:1;min-width:0;max-width:none;border:0}
  .wb-tree-pane+.wb-detail{display:none}
}
@container detail (max-width:620px){
  .wb-detail-scroll{padding:12px 12px 30px}
  .wb-chat,.wb-columns{grid-template-columns:minmax(0,1fr);gap:12px}
  .wb-doc-layout{flex-direction:column}
  .wb-doc-list,.wb-doc-preview{width:100%;max-width:100%;min-width:0;flex:1 1 auto}
  .wb-directory{padding:0 0 8px;border-right:0;border-bottom:1px solid var(--dsw-alias-border-l1);max-height:30vh;overflow:auto}
  .wb-home .wb-card-head{flex-wrap:wrap;gap:6px}
  .wb-home .wb-linkrow{gap:5px}
  .wb-inbox .wb-linkrow>.wb-secondary{display:none}
}
.wb-header .wb-controls>.wb-badge{max-width:180px}
.wb-project-context{max-width:100%}
.wb-pm-entry-feedback{padding:8px 18px 0;flex:none}
.wb-story{display:flex;flex-direction:column;gap:3px;min-width:0;line-height:1.55}
.wb-story-title{font:var(--dsw-font-xs-strong-13);color:var(--dsw-alias-label-primary)}
.wb-error-banner{align-items:flex-start}
.wb-error-details{min-width:0;font:var(--dsw-font-xxs-12);color:var(--dsw-alias-label-tertiary)}
.wb-error-details>summary{cursor:pointer;width:fit-content;max-width:100%}
.wb-error-details[open]>summary{margin-bottom:4px}
.wb-error-details pre,.wb-error-details .wb-event-raw{margin:4px 0 0;white-space:pre-wrap;overflow-wrap:anywhere;max-width:100%;font-size:12px;line-height:1.5}
.wb-banner>.wb-error-details{flex:1 0 100%}
.wb-pm-home{border:1px solid var(--dsw-alias-border-l2);border-radius:var(--dsw-radius-lg);background:var(--dsw-alias-bg-layer-1);padding:18px 20px;display:flex;flex-direction:column;gap:8px;min-width:0}
.wb-pm-context{margin:0;color:var(--dsw-alias-label-tertiary);font:var(--dsw-font-xxs-12);overflow-wrap:anywhere}
.wb-pm-home-title{margin:2px 0 0;font:var(--dsw-font-l-20);line-height:1.3}
.wb-pm-home-desc{margin:0;color:var(--dsw-alias-label-secondary);font:var(--dsw-font-s-14);line-height:1.6;max-width:72ch}
.wb-pm-home-actions{display:flex;flex-wrap:wrap;gap:8px;align-items:center;margin-top:4px}
.wb-btn[data-size=lg]{min-height:36px;padding:0 14px;font:var(--dsw-font-xs-13)}
.wb-pm-tech{margin-top:2px}
.wb-pulse-section{display:flex;flex-direction:column;gap:10px;min-width:0}
.wb-pulse-intro{display:flex;align-items:baseline;gap:8px;flex-wrap:wrap}
.wb-pulse-intro h4{margin:0}
.wb-pulse-intro span{font:var(--dsw-font-xxs-12)}
.wb-pulse{display:grid;grid-template-columns:repeat(4,minmax(0,1fr));gap:10px;align-items:stretch;min-width:0}
.wb-pulse-col{min-width:0;border:1px solid var(--dsw-alias-border-l1);border-radius:var(--dsw-radius-md);background:var(--dsw-alias-bg-layer-1);padding:10px;display:flex;flex-direction:column;gap:8px}
.wb-pulse-col[data-pulse-column=attention]{border-top:2px solid var(--dsw-alias-state-warn-secondary)}
.wb-pulse-col[data-pulse-column=running]{border-top:2px solid var(--dsw-alias-state-business-primary)}
.wb-pulse-col[data-pulse-column=review]{border-top:2px solid var(--dsw-alias-state-warn-primary)}
.wb-pulse-col[data-pulse-column=done]{border-top:2px solid var(--dsw-alias-state-success-primary)}
.wb-pulse-head{display:flex;align-items:center;justify-content:space-between;gap:8px}
.wb-pulse-title{margin:0;font:var(--dsw-font-xs-strong-13)}
.wb-pulse-count{display:inline-flex;align-items:center;justify-content:center;min-width:22px;height:20px;padding:0 6px;border-radius:999px;background:var(--dsw-alias-bg-layer-2);color:var(--dsw-alias-label-secondary);font:var(--dsw-font-xxs-strong-12);font-variant-numeric:tabular-nums}
.wb-pulse-empty{margin:0;color:var(--dsw-alias-label-tertiary);font:var(--dsw-font-xxs-12)}
.wb-pulse-list{list-style:none;margin:0;padding:0;display:flex;flex-direction:column;gap:4px}
.wb-pulse-item{display:flex;flex-direction:column;align-items:flex-start;gap:3px;width:100%;padding:7px 8px;border:0;border-radius:var(--dsw-radius-sm);background:transparent;color:var(--dsw-alias-label-primary);text-align:left;cursor:pointer;font:var(--dsw-font-xs-13)}
.wb-pulse-item:hover{background:var(--dsw-alias-interactive-bg-hover)}
.wb-pulse-item:focus-visible{outline:var(--dsw-focus-ring-width,2px) solid var(--dsw-focus-ring-color,var(--dsw-alias-state-business-primary));outline-offset:-1px}
.wb-pulse-item-title{font:var(--dsw-font-xs-strong-13);line-height:1.45;overflow-wrap:anywhere;display:-webkit-box;-webkit-line-clamp:3;-webkit-box-orient:vertical;overflow:hidden}
.wb-pulse-item-detail{color:var(--dsw-alias-label-secondary);font:var(--dsw-font-xxs-12);line-height:1.5;overflow-wrap:anywhere;display:-webkit-box;-webkit-line-clamp:4;-webkit-box-orient:vertical;overflow:hidden}
.wb-pulse-item-action{color:var(--dsw-alias-state-business-primary);font:var(--dsw-font-xxs-strong-12)}
.wb-recovery{display:flex;flex-direction:column;gap:3px;min-width:0;white-space:normal;overflow-wrap:anywhere;line-height:1.55;padding:6px 8px;border-left:2px solid var(--dsw-alias-state-error-secondary);background:var(--dsw-alias-bg-layer-2);border-radius:var(--dsw-radius-sm);font:var(--dsw-font-xxs-12);color:var(--dsw-alias-label-secondary)}
.wb-recovery strong{color:var(--dsw-alias-label-primary);font:var(--dsw-font-xs-strong-13)}
.wb-settings-summary{margin:8px 0 10px;padding:8px 10px;border-radius:var(--dsw-radius-md);background:var(--dsw-alias-bg-layer-2)}
.wb-work .wb-list-main .wb-error-details{margin-top:2px}
@container detail (max-width:880px){.wb-pulse{grid-template-columns:repeat(2,minmax(0,1fr))}}
@container detail (max-width:470px){.wb-pulse{grid-template-columns:minmax(0,1fr)}.wb-pm-home{padding:14px}.wb-pm-home-title{font:var(--dsw-font-m-18)}}
@container workbench (max-width:540px){
  .wb-header{gap:5px;padding-inline:10px}
  .wb-header .wb-title-block{flex-basis:100%}
  .wb-header .wb-controls{width:100%;gap:5px}
  .wb-header .wb-controls>.wb-badge{display:none}
  .wb-navigation button{padding-inline:7px;min-height:32px}
  .wb-navigation .wb-pages{overflow-x:auto;flex-wrap:nowrap;padding-bottom:2px}
  .wb-pm-entry-feedback{padding:6px 10px 0}
  .wb-inbox .wb-linkrow>.wb-secondary{display:none}
}
@container detail (max-width:520px){
  .wb-list-row{flex-wrap:wrap;align-items:flex-start}
  .wb-list-actions{margin-left:auto}
  .wb-work .wb-list-row>span:first-child{flex-basis:100%}
  .wb-pm-home-actions .wb-btn{flex:1 1 auto}
}
`
    function ensureStyle() {
      if (typeof document === 'undefined' || !document.head) return
      if (document.querySelector('style[data-wb-style=' + JSON.stringify(STYLE_KEY) + ']') !== null) return
      const tag = document.createElement('style')
      tag.setAttribute('data-wb-style', STYLE_KEY)
      tag.dataset.plugin = '@local/dsh-project-workbench'
      tag.textContent = WB_CSS
      document.head.appendChild(tag)
    }
    ensureStyle()


    
    // ---------------------------------------------------------------------------------------------
    // Copy. zh is the key source of truth; en mirrors every key (parity checked by the self-test).
    // ---------------------------------------------------------------------------------------------
    const ZH = {
      'panel.title': '项目工作台',
      'panel.subtitle': '工作区 → 项目 → PM：树状驾驶舱（只读）',
      'panel.loading': '正在加载项目…',
      'panel.loadingSnapshot': '正在加载项目快照…',
      'panel.emptyProjects': '没有已注册的工作区。请先在 DSH 中添加工作区。',
      'panel.errorProjects': '项目列表加载失败',
      'panel.errorSnapshot': '项目快照加载失败',
      'panel.retry': '重试',
      'panel.refresh': '刷新',
      'panel.switchProject': '切换项目',
      'panel.noProject': '选择一个项目',
      'panel.project': '项目',
      'panel.notInitialized': '未初始化',
      'panel.initialized': '已初始化',
      'panel.workspaceMissing': '工作区目录不存在，请确认工作区仍在。',
      'panel.init.title': '把这个工作区变成项目',
      'panel.init.description': '初始化后，你会得到项目主页和一位项目经理（PM）。你只需要直接向 PM 描述想完成的成果，已有工作区文件不会被删除。',
      'panel.init.action': '初始化项目',
      'panel.init.busy': '初始化中…',
      'panel.init.success': '项目已初始化',
      'panel.init.error': '初始化失败',
      'panel.header.stage': '阶段',
      'panel.header.period': '周期',
      'panel.header.health': '健康',
      'panel.header.pending': '待决策',
      'panel.header.enterPM': '进入 PM 对话',
      'panel.header.createPM': '创建 PM 会话',
      'panel.header.enterPMBusy': '正在打开 PM 会话…',
      'panel.header.enterPMError': 'PM 会话打开失败',
      'panel.header.degraded': '实时更新不可用，已降级为手动刷新。',
      'panel.header.reconnect': '重新连接',
      'health.ok': '正常',
      'health.warn': '注意',
      'health.risk': '风险',
      'health.blocked': '阻塞',
      'health.degraded': '降级',
      'health.unknown': '未知',
      'tree.title': '项目树',
      'tree.label': '项目结构树',
      'tree.empty': '项目还没有阶段或切片。进入 PM 对话开始项目。',
      'tree.section.tasks': '任务',
      'tree.section.sessions': '会话',
      'tree.section.documents': '文档',
      'tree.section.decisions': '决策',
      'tree.section.evidence': '证据',
      'tree.stageGate': '门禁 {gate}',
      // 树上的数字必须自带含义：旧实现只给「S3 · D1 · E16」，没人看得懂是什么。
      'tree.count.slices': '{count} 切片',
      'tree.count.detail': '关联对象明细加载中…',
      'tree.count.summary.all': '任务 {tasks} · 会话 {sessions} · 文档 {documents} · 决策 {decisions} · 证据 {evidence}',
      'tree.expand': '展开',
      'tree.collapse': '收起',
      'tree.truncated': '节点过多，仅显示部分对象（可进入 PM 查询）。',
      'tabs.overview': '概览',
      'nav.project': '项目', 'nav.delivery': '交付', 'nav.people': '协作', 'nav.records': '资料',
      'nav.messages': '消息', 'nav.bots': 'Bot', 'nav.peopleLegacy': '协作（旧）',
      'tabs.messages': '消息', 'tabs.members': '成员与 PM 任职',
      'messages.pm': '项目经理 PM', 'messages.title': '消息', 'messages.continue': '继续对话', 'messages.settings': '设置',
      'messages.unbound': '尚未开始对话', 'messages.conflict': '主会话绑定冲突', 'messages.opening': '正在读取…',
      'messages.empty': '当前项目还没有 Bot 成员', 'messages.loadFailed': '读取消息目录失败',
      'messages.privateHint': '每个 Bot 只有一条主对话；执行会话不会出现在这里',
      'nav.tree': '项目树', 'nav.attention': '待处理', 'nav.clear': '暂无待处理事项',
      'nav.queue': '交付决策', 'nav.issues': '状态异常', 'nav.units': '目标与交付',
      'nav.details': '项目详情', 'nav.metrics': '用量与质量', 'nav.summary': '交付进度',
      'tabs.dispatch': '工作项与派单', 'tabs.review': '异常与决策', 'tabs.channels': '频道',
      'tabs.team': 'Bot 团队', 'tabs.schedule': '日程', 'nav.reviewError': '未能读取交付待办',
      'unit.rolled_back': '已回滚', 'unit.stale': '证据已失效', 'unit.rejected': '验收未通过',
      'unit.conflict': '合入冲突', 'unit.blocked': '实现受阻', 'unit.release_verified': '发布已验证',
      'unit.deployed': '已部署', 'unit.merged': '已合入', 'unit.pr_open': '待合入', 'unit.passed': '验收通过',
      'unit.complete': '待验收', 'unit.active': '实现中', 'unit.pending': '待开始',
      'tabs.board': '看板',
      'board.col.open': '待开始',
      'board.col.inProgress': '进行中',
      'board.col.blocked': '阻塞',
      'board.col.doneUnverified': '已交付未验收',
      'board.col.inReview': '待验收',
      'board.col.verified': '已验收',
      'board.col.closed': '已关闭',
      'board.colEmpty': '（空）',
      'board.verifiedBy': '验收 {who}',
      'board.wipHint': '进行中 {count} 项，超过 4 项时先收尾再加新任务（WIP 提示，不强制拦截）。',
      'board.unknownStatus': '{count} 个切片的未知状态未入列（状态值不在看板列定义里）。',

      'tabs.sessions': '会话',
      'tabs.documents': '文档',
      'tabs.decisions': '决策',
      'tabs.timeline': '时间线',
      'tabs.botmemory': 'Bot记忆',
      'tabs.control': '控制台',
      'overview.project': '项目概览',
      'overview.counts.slices': '切片',
      'overview.counts.tasks': '任务',
      'overview.counts.sessions': '会话',
      'overview.counts.documents': '文档',
      'overview.counts.pendingDecisions': '待决策',
      'overview.progress': '进度（已验证）',
      'overview.progressDetail': '{verified} / {total} 已验收',
      'overview.progressDoneUnverified': '{count} 项已交付但未独立验收（不计入进度）',
      'overview.counts.verified': '已验收',
      'overview.counts.inFlight': '进行中',
      'overview.counts.blocked': '阻塞',
      'overview.counts.doneUnverified': '已交付未验收',

      'overview.stages': '阶段与门禁',
      'overview.pm': '项目办公室（PM）',
      'overview.pmNone': '尚未创建 PM 会话',
      'overview.pmHint': '进入 PM 对话开始项目；指令、验收与拍板都在 PM 会话中完成。',
      'overview.recent': '最近事件',
      'overview.noSelection': '单击左侧树节点查看详情。',
      'overview.currentSlice': '当前切片',
      'overview.openTimeline': '查看完整时间线',
      'overview.pendingInbox': '待拍板决策',
      'overview.noPending': '当前没有待拍板的决策。',
      'node.detail': '节点详情',
      'node.fields.id': 'ID',
      'node.fields.status': '状态',
      'node.fields.owner': '负责人',
      'node.fields.ownerRole': '负责角色',
      'node.fields.ownerSession': '负责会话',
      'node.fields.created': '创建时间',
      'node.fields.updated': '更新时间',
      'node.fields.acceptance': '验收标准',
      'node.fields.type': '类型',
      'node.fields.currentVersion': '当前版本',
      'node.fields.logicalKey': '逻辑键',
      'node.fields.author': '作者',
      'node.fields.role': '角色',
      'node.fields.kind': '类型',
      'node.fields.provider': '提供方',
      'node.fields.model': '模型',
      'node.fields.started': '开始时间',
      'node.fields.ended': '结束时间',
      'node.fields.dshSession': 'DSH 会话',
      'node.fields.irreversible': '不可逆',
      'node.fields.recommended': '推荐',
      'node.fields.consequences': '不返工的后果',
      'node.fields.command': '命令',
      'node.fields.result': '结果',
      'node.fields.uri': '位置',
      'node.fields.hash': '内容哈希',
      'node.fields.reasoningEffort': '推理强度',
      'node.fields.handoff': '交接',
      'node.openDoc': '打开文档预览',
      'node.openSession': '打开会话',
      'node.viewTimeline': '查看相关时间线',
      'node.children': '关联对象',
      'node.noChildren': '没有关联对象。',
      'sessions.title': '会话',
      'sessions.readonlyNotice': '用户只和 PM 对话；任务会话对用户只读。',
      'sessions.teamDeferred': 'Team 只读转录暂缓：这里只列会话与产物，不打开转录。',
      'sessions.empty': '还没有会话。进入 PM 对话开始项目。',
      'sessions.emptySlice': '该切片还没有会话。',
      'sessions.filterSlice': '只看切片：{slice}',
      'sessions.allSlices': '显示全部切片',
      'sessions.kind.pm': 'PM',
      'sessions.kind.task': '任务',
      'sessions.kind.qa': '验收',
      'sessions.kind.subagent': '子 agent',
      'sessions.kind.other': '会话',
      'sessions.enterPM': '进入 PM 对话',
      'sessions.open': '打开原始会话（兜底）',
      'sessions.openHint': '平台不提供会话级只读；原始会话仍可输入。请在 PM 中指挥，不要让任务会话直接向你提问。',
      'sessions.noDshSession': '未绑定 DSH 会话',
      'sessions.handoff': '交接文档',
      'sessions.started': '开始 {time}',
      'sessions.ended': '结束 {time}',
      'sessions.emptyHint': '会话由 PM 在项目内拉起，用户不直接新建任务会话。',
      // 2026-12-09：队友「是不是快僵了」必须看得见。数据后端一直有（snapshot 的 liveness/lastSeenAt），
      // 只是面板从来没渲染过。
      'sessions.liveness.alive': '心跳正常',
      'sessions.liveness.stale': '失联 · {minutes} 分钟无心跳',
      'sessions.liveness.unobserved': '无心跳记录',
      'sessions.liveness.ended': '已结束',
      'sessions.failure': '失败 {code}',
      'sessions.silentFor': '沉默 {minutes} 分钟',
      'documents.title': '文档',
      'documents.empty': '还没有文档。任务会话写入文档后在这里预览。',
      'documents.emptySlice': '该切片还没有文档。',
      'documents.select': '选择左侧文档查看 DB 中的内容（不打开仓库文件）。',
      'documents.frozen': '已冻结',
      'documents.version': '版本 v{version}',
      'documents.versionLabel': '版本',
      'documents.versionSelect': '选择版本（只读）',
      'documents.author': '作者',
      'documents.created': '生成时间',
      'documents.noContent': '该版本没有内容。',
      'documents.loading': '正在加载文档…',
      'documents.error': '文档加载失败',
      'documents.back': '返回文档列表',
      'documents.filterSlice': '只看切片：{slice}',
      'documents.filterClear': '显示全部文档',
      'documents.type.prd': '产品需求',
      'documents.type.ux': 'UX 设计',
      'documents.type.adr': '架构决策',
      'documents.type.design': '设计',
      'documents.type.spec': '规格',
      'documents.type.report': '报告',
      'documents.type.handoff': '交接',
      'documents.type.retro': '复盘',
      'decisions.title': '决策收件箱',
      'decisions.pending': '待拍板',
      'decisions.resolved': '已拍板',
      'decisions.empty': '没有待拍板的决策。',
      'decisions.emptyResolved': '还没有已拍板的决策。',
      'decisions.approve': '批准',
      'decisions.reject': '驳回',
      'decisions.confirmTitle': '确认{action}此决策？',
      'decisions.actionApprove': '批准',
      'decisions.actionReject': '驳回',
      'decisions.confirmIrreversible': '不可逆操作：批准后将冻结相关文档、推进阶段并写入门禁审计，且无法撤销。',
      'decisions.confirmIrreversibleControl': '不可逆操作：批准后将把所选答案作为人工批准写入控制面账本，生成带期限的批准记录且无法撤销。',
      'decisions.confirmIrreversibleReject': '不可逆决策：驳回同样会写入门禁审计且无法撤销，请确认。',
      'decisions.confirmHighImpact': '高影响操作：服务端将该决策判定为高影响（不可逆、发布、范围或验收等）。确认后会以你的名义写入人工批准并推进后续流程，且无法撤销，请确认。',
      'decisions.confirmHighImpactReject': '高影响决策：驳回同样会以你的名义写入人工决定记录且无法撤销，请确认。',
      'decisions.confirmCheckbox': '我了解此操作不可撤销，确认继续',
      'decisions.rationale': '理由（可选）',
      'decisions.rationaleReject': '驳回理由（建议填写）',
      'decisions.confirmApprove': '确认批准',
      'decisions.confirmReject': '确认驳回',
      'decisions.cancel': '取消',
      'decisions.submitting': '提交中…',
      'decisions.question': '问题',
      'decisions.options': '选项',
      'decisions.youAreApproving': '这次批准的是：',
      'decisions.chooseFirst': '请先在上方选择一个选项',
      'decisions.approveChoice': '批准 {choice}',
      'decisions.approveHint': '批准「{choice}」并写入项目记录',
      'decisions.answeredAs': '选定：{choice}',
      'decisions.noAnswerRecorded': '（历史决策未记录选的是哪一项）',
      'decisions.recommended': '推荐',
      'decisions.consequences': '后果说明',
      'decisions.irreversible': '不可逆',
      'decisions.highImpact': '高影响',
      'decisions.gate': '门禁 {gate}',
      'decisions.kind.gate': '门禁',
      'decisions.kind.decision': '决策',
      'decisions.statusApproved': '已批准',
      'decisions.statusRejected': '已驳回',
      'decisions.pendingBadge': '待拍板',
      'decisions.success': '决策已提交，时间线与门禁已更新。',
      'decisions.successControl': '控制面决策已记录；已按所选答案保存人工批准与期限。',
      'decisions.successExportPartial': '已批准，但有 {failed} 个文件导出失败。阶段已推进，文件可重新生成。',
      'decisions.exportReplayDone': '导出已补偿：文件全部落盘。',
      'decisions.exportReplayPartial': '已补偿，仍有 {remaining} 个文件失败。',
      'decisions.exportReplay': '重新生成导出',
      'decisions.error': '决策提交失败',
      'decisions.confirmRequired': '不可逆或高影响操作需要二次确认，请重新打开此决策后再确认。',
      'decisions.slice': '切片',
      'decisions.noSlice': '项目级',
      'decisions.emptyHint': '决策由 PM 汇总问题后生成；批准/驳回是人的身份操作。',
      'decisions.resolvedBy': '拍板人',
      'decisions.decidedAt': '拍板时间',
      'timeline.title': '时间线',
      'timeline.empty': '还没有事件。所有写操作都会进入时间线。',
      'timeline.filterKinds': '事件类型',
      'timeline.filterRole': '角色',
      'timeline.filterStage': '阶段',
      'timeline.all': '全部',
      'timeline.refresh': '刷新时间线',
      'timeline.loading': '正在加载事件…',
      'timeline.count': '共 {count} 条事件（当前显示 {shown} 条）',
      'timeline.noMatch': '没有符合过滤条件的事件。',
      'timeline.actor': '操作者',
      'timeline.target': '对象',
      'timeline.slice': '切片',
      'timeline.raw': '原始事件',
      'timeline.openPanel': '进入项目面板',
      'composer.summary': '项目：{name} · 阶段 {stage} · 活跃切片 {slices} · 待决策 {decisions} · 最近：{event}',
      'composer.summaryShort': '项目：{name} · 阶段 {stage} · 待决策 {decisions}',
      'composer.noEvent': '暂无事件',
      'composer.aria': '项目摘要：{text}',
      // ADR-0005：交接换人按钮
      // 2026-12-10：composer 上显示「几个会话在跑、用什么渠道/模型、多快」。
      'composer.sessions': '{count} 个会话在跑',
      // 渠道速率条：一行一条上游渠道，目标是「别撞到上游限速」。
      'composer.channel': '{code} {sessions}会话 · {rpm} RPM · {tpm} TPM',
      'composer.channelOver': '{code} 已超限 · {rpm}/{limit} RPM',
      'composer.channelShort': '{code} {sessions}会话 {rpm}rpm {tpm}tpm',
      'composer.channelNone': '没有会话在跑',
      'composer.channelLimit': '（上限 {rpm} RPM / {tpm} TPM）',
      'composer.channelTip': '最近 {seconds} 秒观测值，不是配额；上限来自 project.json 的 rateLimits.channels',
      'composer.sessionsNone': '没有会话在跑',
      'composer.rate': '{rpm} RPM · {tpm} TPM',
      'composer.rateWindow': '最近 {seconds} 秒的观测值（不是配额）',
      'composer.modelUnknown': '未记录模型',
      'composer.usageTitle': '各会话实时速率（最近 {seconds} 秒）\n{rpm} / {tpm}',
      'composer.rotate': '交接换人',
      'composer.rotatePct': '上下文 {pct}% · 交接换人',
      'composer.rotateTitle': '把当前 PM 的工作写成交接，然后归档它并开一个新 PM。新 PM 首步会读到这份交接，不会失忆；随时可以点，上下文吃紧时更该点。',
      'composer.rotating': '交接中…',
      'composer.rotateWaiting': '等 PM 写交接…',
      'composer.rotateTimeout': 'PM 没在 3 分钟内写出交接。去对话里催一句，或让它跑 session_rotate_pm。',
      'composer.rotateNoAgent': 'PM 会话当前不在线，请求没投递出去（{reason}）。先跟 PM 说一句话唤醒它，再点一次。',
      'composer.rotateReason': '用户从面板点「交接换人」',
      'composer.rotateNote': '（由用户在面板点「交接换人」触发：上一任没来得及写下一步/卡点，请以上面的自动状态为准，先用 project_status 复核再开工。）',
      // ADR-0007：项目指令
      'notes.title': '项目指令',
      'notes.subtitle': '{count} 条生效中 · 每步都会重述给 AI',
      'notes.subtitleEmpty': '把「你口头说的约定」记在这里，AI 每步都会看到',
      'notes.kindLabel': '指令分类',
      'notes.kind.veto': '禁止',
      'notes.kind.directive': '要做',
      'notes.kind.preference': '偏好',
      'notes.kind.todo': '待办',
      'notes.placeholder': '一句一义，例如：派队友优先用 workbuddy 渠道',
      'notes.add': '添加',
      'notes.saving': '保存中…',
      'notes.empty': '还没有指令。AI 只能靠对话里那点上下文，压缩后就忘了。',
      'notes.close': '完成',
      'notes.closeTitle': '标记为已完成（不删除，可查历史）',
      'notes.archivedHint': '另有 {count} 条已关闭（保留历史，不再注入）',
      'notes.foot': '这些是「你对 AI 的工作约定」，不是需求也不是文档：不进导出、不进门禁判据。禁止类优先展示。',

      'badge.aria': '项目阶段与待决策',
      'badge.stage': '阶段 {stage}',
      'badge.slice': '切片 {slice}',
      'badge.pending': '待决策 {count}',
      'badge.back': '回到项目',
      'badge.noSlice': '无当前切片',
      'badge.loading': '项目加载中',
      'sidebar.roleChip': '角色：{role}',
      'sidebar.sliceMark': '切片：{slice}',
      'sidebar.locate': '在项目中定位此切片',
      'sidebar.locateSlice': '在项目中定位切片：{slice}',
      'sidebar.copySlice': '复制切片名',
      'sidebar.openProject': '打开项目工作台',
      'sidebar.moreRow': '{name}：打开项目工作台',
      'sidebar.moreRowPending': '{name}：打开项目工作台（待决策 {count}）',
      'sidebar.pendingBadge': '待决策 {count} 项',
      'sidebar.menuAria': '项目操作',
      'sidebar.project': '项目',
      'sidebar.stage': '阶段',
      'sidebar.slice': '切片',
      'sidebar.decisions': '待决策',
      'sidebar.status': '{name} · {stage} · 待决策 {count}',
      'sidebar.statusShort': '{name} · 待决策 {count}',
      'sidebar.statusAria': '项目状态：{text}',
      'status.active': '进行中',
      'status.pending': '待处理',
      'status.open': '进行中',
      'status.in_progress': '进行中',
      'status.done': '完成',
      'status.completed': '完成',
      'status.complete': '完成',
      'status.blocked': '阻塞',
      'status.review': '待验收',
      'status.draft': '草稿',
      'status.frozen': '已冻结',
      'status.exported': '已导出',
      'status.approved': '已批准',
      'status.rejected': '已驳回',
      'status.expired': '已过期',
      'status.cancelled': '已取消',
      'status.ended': '已结束',
      'status.interrupted': '已中断',
      'status.ready': '就绪',
      'status.waiting': '等待中',
      'status.degraded': '降级',
      'status.unknown': '未知',
      'status.archived': '已归档',
      'status.paused': '已暂停',
      'status.claimed': '已认领',
      'status.running': '运行中',
      'status.failed': '失败',
      'status.error': '错误',
      'status.risk': '风险',
      'status.ok': '正常',
      'event.category.project': '项目',
      'event.category.stage': '阶段',
      'event.category.slice': '切片',
      'event.category.task': '任务',
      'event.category.session': '会话',
      'event.category.doc': '文档',
      'event.category.decision': '决策',
      'event.category.gate': '门禁',
      'event.category.evidence': '证据',
      'event.category.artifact': '产物',
      'event.category.lease': '租约',
      'event.category.import': '导入',
      'event.category.export': '导出',
      'event.category.context': '上下文',
      'event.category.other': '其他',
      'event.kind.project/init': '项目初始化',
      'event.kind.stage/change': '阶段变更',
      'event.kind.slice/create': '切片创建',
      'event.kind.slice/status': '切片状态',
      'event.kind.task/create': '任务创建',
      'event.kind.task/status': '任务状态',
      'event.kind.session/create': '会话创建',
      'event.kind.session/end': '会话结束',
      'event.kind.doc/create': '文档创建',
      'event.kind.doc/version': '文档新版本',
      'event.kind.doc/freeze': '文档冻结',
      'event.kind.doc/export': '文档导出',
      'event.kind.decision/create': '决策创建',
      'event.kind.decision/resolve': '决策拍板',
      'event.kind.gate/submit': '门禁提交',
      'event.kind.gate/approve': '门禁通过',
      'event.kind.gate/reject': '门禁驳回',
      'event.kind.evidence/add': '证据新增',
      'event.kind.artifact/add': '产物新增',
      'event.kind.lease/acquire': '获取租约',
      'event.kind.lease/release': '释放租约',
      'event.kind.import/inbox': '收件箱导入',
      'event.kind.export/snapshot': '导出快照',
      'event.kind.context/downgrade': '上下文降级',
      'error.unauthorized': '未认证或没有访问权限，请刷新页面后重试。',
      'error.forbidden': '没有权限执行该操作。',
      'error.network': '网络请求失败，请稍后重试。',
      'error.notFound': '目标不存在。',
      'error.generic': '操作失败',
      'error.code': '错误码 {code}',
      'common.loading': '加载中…',
      'common.refresh': '刷新',
      'common.cancel': '取消',
      'common.close': '关闭',
      'common.none': '无',
      'common.yes': '是',
      'common.no': '否',
      'common.unknown': '未知',
      'common.copy': '复制 ID',
      'common.copied': '已复制',
      'common.id': 'ID',
      'common.all': '全部',
    }

        const EN = {
      'panel.title': 'Project workbench',
      'panel.subtitle': 'Workspace → project → PM: tree cockpit (read-only)',
      'panel.loading': 'Loading projects…',
      'panel.loadingSnapshot': 'Loading project snapshot…',
      'panel.emptyProjects': 'No registered workspaces. Add a workspace in DSH first.',
      'panel.errorProjects': 'Failed to load projects',
      'panel.errorSnapshot': 'Failed to load project snapshot',
      'panel.retry': 'Retry',
      'panel.refresh': 'Refresh',
      'panel.switchProject': 'Switch project',
      'panel.noProject': 'Select a project',
      'panel.project': 'Project',
      'panel.notInitialized': 'Not initialized',
      'panel.initialized': 'Initialized',
      'panel.workspaceMissing': 'The workspace directory is gone; check that the workspace still exists.',
      'panel.init.title': 'Turn this workspace into a project',
      'panel.init.description': 'After setup, you get a project home and a project manager (PM). Just describe the outcome you want to the PM; existing workspace files are not deleted.',
      'panel.init.action': 'Initialize project',
      'panel.init.busy': 'Initializing…',
      'panel.init.success': 'Project initialized',
      'panel.init.error': 'Initialization failed',
      'panel.header.stage': 'Stage',
      'panel.header.period': 'Period',
      'panel.header.health': 'Health',
      'panel.header.pending': 'Pending',
      'panel.header.enterPM': 'Enter PM chat',
      'panel.header.createPM': 'Create PM session',
      'panel.header.enterPMBusy': 'Opening PM session…',
      'panel.header.enterPMError': 'Failed to open the PM session',
      'panel.header.degraded': 'Live updates are unavailable; the panel fell back to manual refresh.',
      'panel.header.reconnect': 'Reconnect',
      'health.ok': 'Healthy',
      'health.warn': 'Attention',
      'health.risk': 'At risk',
      'health.blocked': 'Blocked',
      'health.degraded': 'Degraded',
      'health.unknown': 'Unknown',
      'tree.title': 'Project tree',
      'tree.label': 'Project structure tree',
      'tree.empty': 'No stages or slices yet. Start the project from the PM chat.',
      'tree.section.tasks': 'Tasks',
      'tree.section.sessions': 'Sessions',
      'tree.section.documents': 'Documents',
      'tree.section.decisions': 'Decisions',
      'tree.section.evidence': 'Evidence',
      'tree.stageGate': 'Gate {gate}',
      'tree.count.slices': '{count} slices',
      'tree.count.detail': 'Loading related objects…',
      'tree.count.summary.all': 'Tasks {tasks} · Sessions {sessions} · Documents {documents} · Decisions {decisions} · Evidence {evidence}',
      'tree.expand': 'Expand',
      'tree.collapse': 'Collapse',
      'tree.truncated': 'Too many nodes; only some objects are shown (ask the PM to query).',
      'tabs.overview': 'Overview',
      'nav.project': 'Project', 'nav.delivery': 'Delivery', 'nav.people': 'Team', 'nav.records': 'Records',
      'nav.messages': 'Messages', 'nav.bots': 'Bots', 'nav.peopleLegacy': 'Team (legacy)',
      'tabs.messages': 'Messages', 'tabs.members': 'Members & PM appointment',
      'messages.pm': 'Project manager (PM)', 'messages.title': 'Messages', 'messages.continue': 'Continue chat', 'messages.settings': 'Settings',
      'messages.unbound': 'No conversation yet', 'messages.conflict': 'Main-session binding conflict', 'messages.opening': 'Loading…',
      'messages.empty': 'No bot members in this project yet', 'messages.loadFailed': 'Could not load message directory',
      'messages.privateHint': 'Each bot has one main conversation; run sessions do not appear here',
      'nav.tree': 'Project tree', 'nav.attention': 'Needs attention', 'nav.clear': 'Nothing pending',
      'nav.queue': 'Delivery decisions', 'nav.issues': 'Anomalies', 'nav.units': 'Goals & units',
      'nav.details': 'Project details', 'nav.metrics': 'Usage & quality', 'nav.summary': 'Delivery progress',
      'tabs.dispatch': 'Work & dispatch', 'tabs.review': 'Review', 'tabs.channels': 'Channels',
      'tabs.team': 'Bots', 'tabs.schedule': 'Schedule', 'nav.reviewError': 'Could not load delivery inbox',
      'unit.rolled_back': 'Rolled back', 'unit.stale': 'Evidence expired', 'unit.rejected': 'Verification failed',
      'unit.conflict': 'Merge conflict', 'unit.blocked': 'Blocked', 'unit.release_verified': 'Release verified',
      'unit.deployed': 'Deployed', 'unit.merged': 'Merged', 'unit.pr_open': 'Awaiting merge', 'unit.passed': 'Verified',
      'unit.complete': 'Awaiting verification', 'unit.active': 'In progress', 'unit.pending': 'Not started',
      'tabs.board': 'Board',
      'board.col.open': 'To do',
      'board.col.inProgress': 'In progress',
      'board.col.blocked': 'Blocked',
      'board.col.doneUnverified': 'Done (unverified)',
      'board.col.inReview': 'In review',
      'board.col.verified': 'Verified',
      'board.col.closed': 'Closed',
      'board.colEmpty': '(empty)',
      'board.verifiedBy': 'verified by {who}',
      'board.wipHint': '{count} items in flight — finish some before adding more (hint only, not enforced).',
      'board.unknownStatus': '{count} slice(s) with unknown status not placed on the board.',

      'tabs.sessions': 'Sessions',
      'tabs.documents': 'Documents',
      'tabs.decisions': 'Decisions',
      'tabs.timeline': 'Timeline',
      'tabs.botmemory': 'Bot Memory',
      'tabs.control': 'Control Room',
      'overview.project': 'Project overview',
      'overview.counts.slices': 'Slices',
      'overview.counts.tasks': 'Tasks',
      'overview.counts.sessions': 'Sessions',
      'overview.counts.documents': 'Documents',
      'overview.counts.pendingDecisions': 'Pending decisions',
      'overview.progress': 'Progress (verified)',
      'overview.progressDetail': '{verified} / {total} verified',
      'overview.progressDoneUnverified': '{count} delivered but not independently verified — not counted in progress',
      'overview.counts.verified': 'Verified',
      'overview.counts.inFlight': 'In flight',
      'overview.counts.blocked': 'Blocked',
      'overview.counts.doneUnverified': 'Done (unverified)',

      'overview.stages': 'Stages and gates',
      'overview.pm': 'Project office (PM)',
      'overview.pmNone': 'No PM session yet',
      'overview.pmHint': 'Enter the PM chat to start the project; instructions, acceptance and sign-off all happen in the PM session.',
      'overview.recent': 'Recent events',
      'overview.noSelection': 'Click a tree node to see its details.',
      'overview.currentSlice': 'Current slice',
      'overview.openTimeline': 'Open full timeline',
      'overview.pendingInbox': 'Decisions awaiting sign-off',
      'overview.noPending': 'No decisions are awaiting sign-off.',
      'node.detail': 'Node detail',
      'node.fields.id': 'ID',
      'node.fields.status': 'Status',
      'node.fields.owner': 'Owner',
      'node.fields.ownerRole': 'Owner role',
      'node.fields.ownerSession': 'Owner session',
      'node.fields.created': 'Created',
      'node.fields.updated': 'Updated',
      'node.fields.acceptance': 'Acceptance',
      'node.fields.type': 'Type',
      'node.fields.currentVersion': 'Current version',
      'node.fields.logicalKey': 'Logical key',
      'node.fields.author': 'Author',
      'node.fields.role': 'Role',
      'node.fields.kind': 'Kind',
      'node.fields.provider': 'Provider',
      'node.fields.model': 'Model',
      'node.fields.started': 'Started',
      'node.fields.ended': 'Ended',
      'node.fields.dshSession': 'DSH session',
      'node.fields.irreversible': 'Irreversible',
      'node.fields.recommended': 'Recommended',
      'node.fields.consequences': 'Cost of not reworking',
      'node.fields.command': 'Command',
      'node.fields.result': 'Result',
      'node.fields.uri': 'Location',
      'node.fields.hash': 'Content hash',
      'node.fields.reasoningEffort': 'Reasoning effort',
      'node.fields.handoff': 'Handoff',
      'node.openDoc': 'Open document preview',
      'node.openSession': 'Open session',
      'node.viewTimeline': 'View related timeline',
      'node.children': 'Related objects',
      'node.noChildren': 'No related objects.',
      'sessions.title': 'Sessions',
      'sessions.readonlyNotice': 'The user talks only to the PM; task sessions are read-only for the user.',
      'sessions.teamDeferred': 'Team read-only transcript is deferred: sessions and artifacts are listed, transcripts are not opened.',
      'sessions.empty': 'No sessions yet. Enter the PM chat to start the project.',
      'sessions.emptySlice': 'This slice has no sessions yet.',
      'sessions.filterSlice': 'Slice filter: {slice}',
      'sessions.allSlices': 'Show all slices',
      'sessions.kind.pm': 'PM',
      'sessions.kind.task': 'Task',
      'sessions.kind.qa': 'Verification',
      'sessions.kind.subagent': 'Subagent',
      'sessions.kind.other': 'Session',
      'sessions.enterPM': 'Enter PM chat',
      'sessions.open': 'Open original session (fallback)',
      'sessions.openHint': 'The platform has no per-session read-only mode; original sessions still accept input. Command through the PM instead of instructing task sessions directly.',
      'sessions.noDshSession': 'No DSH session bound',
      'sessions.handoff': 'Handoff doc',
      'sessions.started': 'Started {time}',
      'sessions.ended': 'Ended {time}',
      'sessions.emptyHint': 'The PM creates sessions inside the project; users never create task sessions directly.',
      'sessions.liveness.alive': 'Heartbeat OK',
      'sessions.liveness.stale': 'Unresponsive · no heartbeat for {minutes} min',
      'sessions.liveness.unobserved': 'No heartbeat yet',
      'sessions.liveness.ended': 'Ended',
      'sessions.failure': 'Failed {code}',
      'sessions.silentFor': 'silent for {minutes} min',
      'documents.title': 'Documents',
      'documents.empty': 'No documents yet. Documents written by task sessions appear here.',
      'documents.emptySlice': 'This slice has no documents yet.',
      'documents.select': 'Pick a document on the left to read its DB content (repository files are never opened).',
      'documents.frozen': 'Frozen',
      'documents.version': 'Version v{version}',
      'documents.versionLabel': 'Version',
      'documents.versionSelect': 'Select version (read-only)',
      'documents.author': 'Author',
      'documents.created': 'Created',
      'documents.noContent': 'This version has no content.',
      'documents.loading': 'Loading document…',
      'documents.error': 'Failed to load the document',
      'documents.back': 'Back to document list',
      'documents.filterSlice': 'Slice filter: {slice}',
      'documents.filterClear': 'Show all documents',
      'documents.type.prd': 'PRD',
      'documents.type.ux': 'UX design',
      'documents.type.adr': 'ADR',
      'documents.type.design': 'Design',
      'documents.type.spec': 'Spec',
      'documents.type.report': 'Report',
      'documents.type.handoff': 'Handoff',
      'documents.type.retro': 'Retrospective',
      'decisions.title': 'Decision inbox',
      'decisions.pending': 'Awaiting sign-off',
      'decisions.resolved': 'Settled',
      'decisions.empty': 'No decisions are awaiting sign-off.',
      'decisions.emptyResolved': 'No decisions have been settled yet.',
      'decisions.approve': 'Approve',
      'decisions.reject': 'Reject',
      'decisions.confirmTitle': 'Confirm {action} for this decision?',
      'decisions.actionApprove': 'approval',
      'decisions.actionReject': 'rejection',
      'decisions.confirmIrreversible': 'Irreversible action: approving freezes related documents, advances the stage and writes gate audit rows; it cannot be undone.',
      'decisions.confirmIrreversibleControl': 'Irreversible action: approving records the selected answer as a human approval in the control-plane ledger with a validity window; it cannot be undone.',
      'decisions.confirmIrreversibleReject': 'Irreversible decision: rejecting it also writes gate audit rows and cannot be undone. Please confirm.',
      'decisions.confirmHighImpact': 'High-impact action: the server classifies this decision as high impact (irreversible, release, scope or acceptance). Confirming records your human approval and advances the workflow; it cannot be undone here.',
      'decisions.confirmHighImpactReject': 'High-impact decision: rejecting it also records your decision under your name and cannot be undone here. Please confirm.',
      'decisions.confirmCheckbox': 'I understand this action is irreversible and want to continue',
      'decisions.rationale': 'Rationale (optional)',
      'decisions.rationaleReject': 'Rejection rationale (recommended)',
      'decisions.confirmApprove': 'Confirm approval',
      'decisions.confirmReject': 'Confirm rejection',
      'decisions.cancel': 'Cancel',
      'decisions.submitting': 'Submitting…',
      'decisions.question': 'Question',
      'decisions.options': 'Options',
      'decisions.youAreApproving': 'You are approving:',
      'decisions.chooseFirst': 'Pick an option above first',
      'decisions.approveChoice': 'Approve {choice}',
      'decisions.approveHint': 'Approve "{choice}" and record it in the project',
      'decisions.answeredAs': 'Chosen: {choice}',
      'decisions.noAnswerRecorded': '(legacy decision: the chosen option was not recorded)',
      'decisions.successExportPartial': 'Approved — but {failed} file(s) failed to export. The stage advanced; you can regenerate the files.',
      'decisions.exportReplayDone': 'Export replayed: all files are now on disk.',
      'decisions.exportReplayPartial': 'Export replayed, {remaining} file(s) still failing.',
      'decisions.exportReplay': 'Regenerate exports',
      'decisions.recommended': 'Recommended',
      'decisions.consequences': 'Consequences',
      'decisions.irreversible': 'Irreversible',
      'decisions.highImpact': 'High impact',
      'decisions.gate': 'Gate {gate}',
      'decisions.kind.gate': 'Gate',
      'decisions.kind.decision': 'Decision',
      'decisions.statusApproved': 'Approved',
      'decisions.statusRejected': 'Rejected',
      'decisions.pendingBadge': 'Awaiting sign-off',
      'decisions.success': 'Decision submitted; timeline and gate are updated.',
          'decisions.successControl': 'Control-plane decision recorded with the selected answer, human approval and validity window.',
      'decisions.error': 'Failed to submit the decision',
      'decisions.confirmRequired': 'Irreversible or high-impact actions need a second confirmation. Reopen this decision and confirm again.',
      'decisions.slice': 'Slice',
      'decisions.noSlice': 'Project level',
      'decisions.emptyHint': 'The PM aggregates questions into decisions; approving or rejecting is a human action.',
      'decisions.resolvedBy': 'Decided by',
      'decisions.decidedAt': 'Decided at',
          'timeline.title': 'Timeline',
      'timeline.empty': 'No events yet. Every write lands on the timeline.',
      'timeline.filterKinds': 'Event type',
      'timeline.filterRole': 'Role',
      'timeline.filterStage': 'Stage',
      'timeline.all': 'All',
      'timeline.refresh': 'Refresh timeline',
      'timeline.loading': 'Loading events…',
      'timeline.count': '{count} events in total ({shown} shown)',
      'timeline.noMatch': 'No events match the filters.',
      'timeline.actor': 'Actor',
      'timeline.target': 'Object',
      'timeline.slice': 'Slice',
      'timeline.raw': 'Raw event',
      'timeline.openPanel': 'Open project panel',
      'composer.summary': 'Project: {name} · stage {stage} · active slices {slices} · pending {decisions} · latest: {event}',
      'composer.summaryShort': 'Project: {name} · stage {stage} · pending {decisions}',
      'composer.noEvent': 'no events yet',
      'composer.aria': 'Project summary: {text}',
      // ADR-0005：hand over and rotate
      'composer.sessions': '{count} sessions running',
      'composer.channel': '{code} {sessions} sessions · {rpm} RPM · {tpm} TPM',
      'composer.channelOver': '{code} over limit · {rpm}/{limit} RPM',
      'composer.channelShort': '{code} {sessions}s {rpm}rpm {tpm}tpm',
      'composer.channelNone': 'No sessions running',
      'composer.channelLimit': ' (limit {rpm} RPM / {tpm} TPM)',
      'composer.channelTip': 'observed over the last {seconds}s, not a quota; limits come from project.json rateLimits.channels',
      'composer.sessionsNone': 'No sessions running',
      'composer.rate': '{rpm} RPM · {tpm} TPM',
      'composer.rateWindow': 'observed over the last {seconds}s (not a quota)',
      'composer.modelUnknown': 'model not recorded',
      'composer.usageTitle': 'Per-session live rate (last {seconds}s)\n{rpm} / {tpm}',
      'composer.rotate': 'Hand over',
      'composer.rotatePct': 'Context {pct}% · hand over',
      'composer.rotateTitle': 'Write the current PM handover, archive it, and open a fresh PM. The new PM reads the handover on its first step, so nothing is lost. Safe to click anytime; do it earlier when context is tight.',
      'composer.rotating': 'Handing over…',
      'composer.rotateWaiting': 'Waiting for the PM to write…',
      'composer.rotateTimeout': 'The PM did not write a handover within 3 minutes. Nudge it in the chat, or ask it to run session_rotate_pm.',
      'composer.rotateNoAgent': 'The PM session is not live, so the request was not delivered ({reason}). Wake it with a message, then click again.',
      'composer.rotateReason': 'user clicked "hand over" in the panel',
      'composer.rotateNote': '(Triggered by the user clicking "hand over": the previous PM did not write next steps or blockers. Trust the auto-generated state above and re-check with project_status before continuing.)',
      // ADR-0007: project directives
      'notes.title': 'Directives',
      'notes.subtitle': '{count} active · restated every step',
      'notes.subtitleEmpty': 'Record the rules you said out loud; the AI sees them every step',
      'notes.kindLabel': 'directive kind',
      'notes.kind.veto': 'Never',
      'notes.kind.directive': 'Always',
      'notes.kind.preference': 'Prefer',
      'notes.kind.todo': 'Todo',
      'notes.placeholder': 'One rule per line, e.g. prefer the workbuddy channel for teammates',
      'notes.add': 'Add',
      'notes.saving': 'Saving…',
      'notes.empty': 'No directives yet. The AI only has whatever survives in the conversation.',
      'notes.close': 'Done',
      'notes.closeTitle': 'Mark as done (kept for history, no longer injected)',
      'notes.archivedHint': '{count} more closed (kept for history, not injected)',
      'notes.foot': 'These are working agreements with the AI, not requirements or documents: not exported, not part of gate criteria. Vetoes are shown first.',

      'badge.aria': 'Project stage and pending decisions',
      'badge.stage': 'Stage {stage}',
      'badge.slice': 'Slice {slice}',
      'badge.pending': 'Pending {count}',
      'badge.back': 'Back to project',
      'badge.noSlice': 'No current slice',
      'badge.loading': 'Loading project',
      'sidebar.roleChip': 'Role: {role}',
      'sidebar.sliceMark': 'Slice: {slice}',
      'sidebar.locate': 'Locate this slice in the project',
      'sidebar.locateSlice': 'Locate slice: {slice}',
      'sidebar.copySlice': 'Copy slice name',
      'sidebar.openProject': 'Open project workbench',
      'sidebar.moreRow': '{name}: open project workbench',
      'sidebar.moreRowPending': '{name}: open project workbench ({count} pending)',
      'sidebar.pendingBadge': '{count} pending decisions',
      'sidebar.menuAria': 'Project actions',
      'sidebar.project': 'Project',
      'sidebar.stage': 'Stage',
      'sidebar.slice': 'Slice',
      'sidebar.decisions': 'Pending decisions',
      'sidebar.status': '{name} · {stage} · pending {count}',
      'sidebar.statusShort': '{name} · pending {count}',
      'sidebar.statusAria': 'Project status: {text}',
      'status.active': 'Active',
      'status.pending': 'Pending',
      'status.open': 'Open',
      'status.in_progress': 'In progress',
      'status.done': 'Done',
      'status.completed': 'Completed',
      'status.complete': 'Complete',
      'status.blocked': 'Blocked',
      'status.review': 'In review',
      'status.draft': 'Draft',
      'status.frozen': 'Frozen',
      'status.exported': 'Exported',
      'status.approved': 'Approved',
      'status.rejected': 'Rejected',
      'status.expired': 'Expired',
      'status.cancelled': 'Cancelled',
      'status.ended': 'Ended',
      'status.interrupted': 'Interrupted',
      'status.ready': 'Ready',
      'status.waiting': 'Waiting',
      'status.degraded': 'Degraded',
      'status.unknown': 'Unknown',
      'status.archived': 'Archived',
      'status.paused': 'Paused',
      'status.claimed': 'Claimed',
      'status.running': 'Running',
      'status.failed': 'Failed',
      'status.error': 'Error',
      'status.risk': 'At risk',
      'status.ok': 'Healthy',
      'event.category.project': 'Project',
      'event.category.stage': 'Stage',
      'event.category.slice': 'Slice',
      'event.category.task': 'Task',
      'event.category.session': 'Session',
      'event.category.doc': 'Document',
      'event.category.decision': 'Decision',
      'event.category.gate': 'Gate',
      'event.category.evidence': 'Evidence',
      'event.category.artifact': 'Artifact',
      'event.category.lease': 'Lease',
      'event.category.import': 'Import',
      'event.category.export': 'Export',
      'event.category.context': 'Context',
      'event.category.other': 'Other',
      'event.kind.project/init': 'Project initialized',
      'event.kind.stage/change': 'Stage changed',
      'event.kind.slice/create': 'Slice created',
      'event.kind.slice/status': 'Slice status',
      'event.kind.task/create': 'Task created',
      'event.kind.task/status': 'Task status',
      'event.kind.session/create': 'Session created',
      'event.kind.session/end': 'Session ended',
      'event.kind.doc/create': 'Document created',
      'event.kind.doc/version': 'Document version',
      'event.kind.doc/freeze': 'Document frozen',
      'event.kind.doc/export': 'Document exported',
      'event.kind.decision/create': 'Decision created',
      'event.kind.decision/resolve': 'Decision settled',
      'event.kind.gate/submit': 'Gate submitted',
      'event.kind.gate/approve': 'Gate approved',
      'event.kind.gate/reject': 'Gate rejected',
      'event.kind.evidence/add': 'Evidence added',
      'event.kind.artifact/add': 'Artifact added',
      'event.kind.lease/acquire': 'Lease acquired',
      'event.kind.lease/release': 'Lease released',
      'event.kind.import/inbox': 'Inbox imported',
      'event.kind.export/snapshot': 'Snapshot exported',
      'event.kind.context/downgrade': 'Context downgraded',
      'error.unauthorized': 'Not authenticated or not allowed. Refresh the page and try again.',
      'error.forbidden': 'You do not have permission to do that.',
      'error.network': 'Network request failed. Try again shortly.',
      'error.notFound': 'The target does not exist.',
      'error.generic': 'The operation failed',
      'error.code': 'Error code {code}',
      'common.loading': 'Loading…',
      'common.refresh': 'Refresh',
      'common.cancel': 'Cancel',
      'common.close': 'Close',
      'common.none': 'None',
      'common.yes': 'Yes',
      'common.no': 'No',
      'common.unknown': 'Unknown',
      'common.copy': 'Copy ID',
      'common.copied': 'Copied',
      'common.id': 'ID',
      'common.all': 'All',
    }

    const ZH_KEYS = new Set(Object.keys(ZH))
    const EN_KEYS = new Set(Object.keys(EN))
    function hasCopy(key) {
      return ZH_KEYS.has(key)
    }
    function statusKey(status) {
      if (typeof status !== 'string' || status === '') return null
      const key = 'status.' + status
      return hasCopy(key) ? key : null
    }
    function eventKindKey(kind) {
      if (typeof kind !== 'string' || kind === '') return null
      const key = 'event.kind.' + kind
      return hasCopy(key) ? key : null
    }
    function docTypeKey(type) {
      const key = 'documents.type.' + type
      return hasCopy(key) ? key : null
    }
    function categoryKey(category) {
      const key = EVENT_CATEGORY_LABELS[category]
      return key && hasCopy(key) ? key : null
    }
    function healthKey(health) {
      return HEALTH_KEYS[String(health || '').toLowerCase()] || null
    }
    // Fallback translator used only if the slot framework does not hand us a t seat (e.g. node tests).
    function fallbackTranslate(key, params) {
      const localeIsEnglish =
        typeof document !== 'undefined' &&
        document.documentElement &&
        /^en/i.test(String(document.documentElement.lang || ''))
      const dict = localeIsEnglish ? EN : ZH
      const text = Object.prototype.hasOwnProperty.call(dict, key)
        ? dict[key]
        : Object.prototype.hasOwnProperty.call(ZH, key)
          ? ZH[key]
          : key
      return interpolate(text, params)
    }



    
    // =============================================================================================
    // Pure data transforms (no React / DOM / ctx). Exported through __pure for node self-tests.
    // =============================================================================================

    /** Replace {name} placeholders in a localized string; unknown placeholders are kept verbatim. */
    function interpolate(text, params) {
      if (params === undefined || params === null) return String(text)
      return String(text).replace(/\{(\w+)\}/g, (match, key) =>
        params[key] === undefined || params[key] === null ? match : String(params[key]),
      )
    }

    /** Normalize a filesystem path for comparison: forward slashes, no trailing slash, Windows cased. */
    function normalizePath(value) {
      if (typeof value !== 'string' || value === '') return ''
      let path = value.replace(/\\/g, '/')
      if (/^[a-zA-Z]:\//.test(path)) path = path.toLowerCase()
      while (path.length > 1 && path.endsWith('/')) path = path.slice(0, -1)
      return path
    }

    /** Whether two paths name the same location (case-insensitive on Windows drive paths). */
    function samePath(left, right) {
      const a = normalizePath(left)
      const b = normalizePath(right)
      return a !== '' && a === b
    }

    /** Match a session cwd to a project: exact root first, then the longest containing root. */
    function matchProjectByCwd(projects, cwd) {
      const target = normalizePath(cwd)
      if (target === '' || !Array.isArray(projects)) return undefined
      let best
      for (const project of projects) {
        const root = normalizePath(project && project.root)
        if (root === '') continue
        if (target === root) return project
        if (target.startsWith(root + '/') && (best === undefined || root.length > normalizePath(best.root).length)) {
          best = project
        }
      }
      return best
    }

    /** Match a project to the DSH workspace registry id (fallback when cwd is unavailable). */
    function matchProjectByWorkspace(projects, workspaceId) {
      if (!Array.isArray(projects) || typeof workspaceId !== 'string') return undefined
      return projects.find((project) => project && project.workspaceId === workspaceId)
    }

    /** User-facing project name: DB project name first, workspace title second. */
    function projectDisplayName(project) {
      if (!project) return ''
      return project.name || project.title || project.root || ''
    }

    /** Find the active PM session row in a normalized snapshot. */
    function findPMSession(snapshot) {
      if (snapshot && snapshot.pm && typeof snapshot.pm === 'object') return snapshot.pm
      const sessions = snapshot && Array.isArray(snapshot.sessions) ? snapshot.sessions : []
      return sessions.find((row) => row && row.kind === PM_ROLE && row.status === 'active')
        || sessions.find((row) => row && row.kind === PM_ROLE)
    }

    /** Whether one sessions-table row is the PM row for a DSH session id. */
    function isPMSessionRow(row, sessionId) {
      return !!row && row.kind === PM_ROLE && typeof sessionId === 'string' && row.dshSessionId === sessionId
    }

    /** Agent preset recorded by a DSH session summary (projectionValues.agentPreset). */
    function sessionPreset(summary) {
      if (!summary) return undefined
      const values = summary.projectionValues
      return values && typeof values.agentPreset === 'string' ? values.agentPreset : undefined
    }

    /** Normalize the snapshot payload defensively; missing arrays become empty arrays. */
    function normalizeSnapshot(data) {
      const value = data && typeof data === 'object' ? data : {}
      return {
        initialized: value.initialized !== false,
        revision: Number.isFinite(value.revision) ? value.revision : null,
        project: value.project && typeof value.project === 'object' ? value.project : null,
        stages: Array.isArray(value.stages) ? value.stages : [],
        tree: Array.isArray(value.tree) ? value.tree : [],
        timeline: Array.isArray(value.timeline) ? value.timeline : [],
        sessions: Array.isArray(value.sessions) ? value.sessions : [],
        // 2026-12-10：会话速率（RPM/TPM）与模型。必须显式透传，否则 composer 上又是一片空白
        // —— 这个坑本仓已经踩过三次（progress / pmPressure / notes）。
        sessionUsage: Array.isArray(value.sessionUsage) ? value.sessionUsage : [],
        // 2026-12-10：按渠道聚合的速率（限速是上游按渠道算的，不是按会话算的）。
        channelUsage: value.channelUsage && typeof value.channelUsage === 'object' ? value.channelUsage : null,
        usageWindowSeconds: Number.isFinite(value.usageWindowSeconds) ? value.usageWindowSeconds : 60,
        pm: value.pm && typeof value.pm === 'object' ? value.pm : null,
        // ADR-0005：PM 上下文压力（Host 侧内存观测，重启后第一步重算）。归一化时必须显式透传，
        // 否则「交接换人」按钮永远拿不到报警态（同 v5 progress 那次「后端算好前端看不见」的坑）。
        pmPressure: value.pmPressure && typeof value.pmPressure === 'object' ? value.pmPressure : null,
        // ADR-0007：项目指令。归一化必须显式透传，否则面板看不到（同 progress/pmPressure 的坑）。
        notes: Array.isArray(value.notes) ? value.notes : [],
        // ADR-0005 §2.7：交接版本（按钮靠它判断 PM 写完没有）。
        handover: value.handover && typeof value.handover === 'object' ? value.handover : null,
        root: typeof value.root === 'string' ? value.root : null,
        workspaceId: typeof value.workspaceId === 'string' ? value.workspaceId : null,
        pendingDecisions: Array.isArray(value.pendingDecisions) ? value.pendingDecisions : [],
        resolvedControlDecisions: Array.isArray(value.resolvedControlDecisions) ? value.resolvedControlDecisions : [],
        recentTimeline: Array.isArray(value.recentTimeline) ? value.recentTimeline : [],
        truncated: value.truncated === true,
        degraded: value.degraded === true,
        counts: value.counts && typeof value.counts === 'object' ? value.counts : null,
        // v5：进度（唯一口径 = verified）。必须显式透传，否则归一化时会被丢掉，
        // 面板就永远只能显示计数卡（这正是「后端算了但前端看不见」的坑）。
        progress: value.progress && typeof value.progress === 'object' ? value.progress : null,
      }
    }

    /** Normalize the /projects payload into a stable list. */
    function normalizeProjects(data) {
      const value = data && typeof data === 'object' ? data : {}
      const list = Array.isArray(value.projects) ? value.projects : []
      return list
        .filter((item) => item && typeof item === 'object' && typeof item.root === 'string')
        .map((item) => ({
          workspaceId: typeof item.workspaceId === 'string' ? item.workspaceId : '',
          root: item.root,
          title: typeof item.title === 'string' ? item.title : item.root,
          exists: item.exists !== false,
          initialized: item.initialized === true,
          projectId: typeof item.projectId === 'string' ? item.projectId : null,
          name: typeof item.name === 'string' ? item.name : '',
          stage: item.stage === undefined ? null : item.stage,
          pendingDecisions: Number.isFinite(item.pendingDecisions) ? item.pendingDecisions : 0,
        }))
    }

    /** Event category derived from the kind prefix (doc/version -> doc). */
    function eventCategory(kind) {
      if (typeof kind !== 'string' || kind === '') return 'other'
      const prefix = kind.split('/')[0]
      return Object.prototype.hasOwnProperty.call(EVENT_CATEGORY_LABELS, prefix) ? prefix : 'other'
    }

    /** Locate the stage record a project/project.stage value points at (id, key or name). */
    function findStage(stages, projectStage) {
      if (!Array.isArray(stages) || stages.length === 0) return undefined
      if (projectStage === undefined || projectStage === null || projectStage === '') return undefined
      return stages.find((stage) => stage && (stage.id === projectStage || stage.key === projectStage || stage.name === projectStage))
    }

    /** The currently active stage: project.stage pointer first, else the row whose status is active. */
    function currentStage(stages, projectStage) {
      return findStage(stages, projectStage)
        || (Array.isArray(stages) ? stages.find((stage) => stage && stage.status === 'active') : undefined)
    }

    /** Stable stage label: "S1 产品" when both parts exist. */
    /**
     * Human label for a `stage` value that may arrive in either wire shape:
     * the `/projects` list sends a stage RECORD (`{id,key,name,status}` or null),
     * snapshots send the project's stage POINTER (a string like "S1"). Never
     * `String()` a record — that renders "[object Object]".
     */
    function stageText(stage) {
      if (stage === undefined || stage === null || stage === '') return ''
      if (typeof stage === 'object') return stageLabel(stage)
      return String(stage)
    }

    function stageLabel(stage) {
      if (!stage) return ''
      const key = stage.key || stage.id || ''
      const name = stage.name || ''
      if (key && name) return key + ' ' + name
      return name || key
    }

    /** Status tone used by badges/dots (busy/success/warn/danger/neutral). */
    function toneOfStatus(status) {
      const value = String(status || '').toLowerCase()
      return STATUS_TONES[value] || 'neutral'
    }

    /** Localized status label with a raw-value fallback. */
    function statusLabel(status, t) {
      if (status === undefined || status === null || status === '') return ''
      const key = statusKey(String(status))
      return key ? t(key) : String(status)
    }

    /** Localized event-kind label with a raw-value fallback. */
    function eventLabel(kind, t) {
      const key = eventKindKey(kind)
      return key ? t(key) : String(kind || '')
    }

    /** Localized document-type label with a raw-value fallback. */
    function docTypeLabel(type, t) {
      const key = docTypeKey(type)
      return key ? t(key) : String(type || '')
    }

    /** Localized health label with a raw-value fallback. */
    function healthLabel(health, t) {
      if (health === undefined || health === null || health === '') return t('common.unknown')
      const raw = typeof health === 'string' ? health : health.status || health.level || health.kind
      const key = healthKey(raw)
      return key ? t(key) : String(raw === undefined ? health : raw)
    }

    /** Flatten the snapshot tree into per-kind collections (the tree carries the child arrays). */
    function collectTreeData(tree) {
      const out = { stages: [], slices: [], tasks: [], sessions: [], documents: [], decisions: [], evidence: [] }
      if (!Array.isArray(tree)) return out
      for (const branch of tree) {
        if (!branch || typeof branch !== 'object') continue
        if (branch.stage) out.stages.push(branch.stage)
        const slices = Array.isArray(branch.slices) ? branch.slices : []
        for (const entry of slices) {
          if (!entry || typeof entry !== 'object') continue
          if (entry.slice) out.slices.push(entry.slice)
          for (const group of TREE_GROUPS) {
            const items = Array.isArray(entry[group.key]) ? entry[group.key] : []
            for (const item of items) {
              if (item && typeof item === 'object') out[group.key].push(item)
            }
          }
        }
      }
      return out
    }

    /** Map sliceId -> stage key (S1..S7) from the snapshot tree. */
    function stageBySliceMap(tree) {
      const map = new Map()
      if (!Array.isArray(tree)) return map
      for (const branch of tree) {
        const stage = branch && branch.stage
        if (!stage) continue
        const key = stage.key || stage.id
        const slices = Array.isArray(branch.slices) ? branch.slices : []
        for (const entry of slices) {
          const slice = entry && entry.slice
          if (slice && slice.id) map.set(slice.id, key)
        }
      }
      return map
    }

    /** Map sliceId -> slice title from the snapshot tree. */
    function sliceTitleMap(tree) {
      const map = new Map()
      if (!Array.isArray(tree)) return map
      for (const branch of tree) {
        const slices = branch && Array.isArray(branch.slices) ? branch.slices : []
        for (const entry of slices) {
          const slice = entry && entry.slice
          if (slice && slice.id) map.set(slice.id, slice.title || slice.key || slice.id)
        }
      }
      return map
    }

    /** Map sessions-table id and dshSessionId -> display name. */
    function sessionTitleMap(sessions) {
      const map = new Map()
      if (!Array.isArray(sessions)) return map
      for (const row of sessions) {
        if (!row || typeof row !== 'object') continue
        if (row.id) map.set(row.id, row.name || row.id)
        if (row.dshSessionId) map.set(row.dshSessionId, row.name || row.dshSessionId)
      }
      return map
    }

    /**
     * Flatten the stage -> slice -> group -> item tree into visible rows for the left navigation.
     * expanded may be a Set or a plain object keyed by row key.
     */
    function flattenTree(tree, expanded) {
      const rows = []
      const isOpen = (key) => {
        if (!expanded) return false
        if (typeof expanded.has === 'function') return expanded.has(key)
        return expanded[key] === true
      }
      const stages = Array.isArray(tree) ? tree : []
      for (const branch of stages) {
        const stage = branch && branch.stage
        if (!stage) continue
        const stageKey = 'stage:' + (stage.id || stage.key)
        const slices = Array.isArray(branch.slices) ? branch.slices : []
        rows.push({
          key: stageKey, kind: 'stage', depth: 0, stage, slice: null, node: stage,
          expandable: slices.length > 0, expanded: isOpen(stageKey), count: slices.length,
        })
        if (!isOpen(stageKey)) continue
        for (const entry of slices) {
          const slice = entry && entry.slice
          if (!slice) continue
          const sliceKey = 'slice:' + slice.id
          const counts = entry.counts && typeof entry.counts === 'object' ? entry.counts : {}
          rows.push({
            key: sliceKey, kind: 'slice', depth: 1, stage, slice, node: slice,
            expandable: true, expanded: isOpen(sliceKey), counts,
          })
          if (!isOpen(sliceKey)) continue
          // 快照里的 tree 只带 counts，不带子对象明细（全量走 /slice 详情）。
          // 旧实现直接拿 items.length 当数量又当可展开判据 —— 于是分组行恒为 0、
          // 永远展不开，而同一行的摘要徽标（读 counts）却是对的，界面自相矛盾。
          // 现在：数量取 counts[group]（与徽标同源），可展开取决于是否已有明细；
          // 还没取到明细时标 pendingDetail，让行上能看到「加载中」而不是一个假的 0。
          for (const group of TREE_GROUPS) {
            const items = Array.isArray(entry[group.key]) ? entry[group.key] : []
            const declaredRaw = Number(counts[group.key])
            const declared = Number.isFinite(declaredRaw) ? declaredRaw : 0
            const total = Math.max(declared, items.length)
            const groupKey = sliceKey + ':' + group.key
            rows.push({
              key: groupKey, kind: 'group', group: group.key, depth: 2, stage, slice, node: null,
              expandable: items.length > 0, expanded: isOpen(groupKey), count: total,
              pendingDetail: total > 0 && items.length === 0,
            })
            if (!isOpen(groupKey)) continue
            for (const item of items) {
              if (!item || typeof item !== 'object') continue
              rows.push({
                key: group.key + ':' + (item.id || item.dshSessionId || 'row'),
                kind: group.type, depth: 3, stage, slice, node: item, group: group.key,
              })
            }
          }
        }
      }
      return rows
    }

    /**
     * 把按需取回的切片明细合并进树投影。
     *
     * 为什么需要：tree 只带 counts（为了快照体积），子对象明细由 /slice 返回。
     * 把两处数据并到同一条树上，树的分组行与右侧「关联对象」才和摘要徽标说的是同一件事。
     */
    function mergeSliceDetails(tree, details) {
      if (!Array.isArray(tree)) return tree
      if (!details || typeof details.get !== 'function' || details.size === 0) return tree
      let changedAny = false
      const merged = tree.map((branch) => {
        const slices = branch && Array.isArray(branch.slices) ? branch.slices : []
        let branchChanged = false
        const nextSlices = slices.map((entry) => {
          const id = entry && entry.slice ? entry.slice.id : undefined
          const detail = id ? details.get(id) : undefined
          if (!detail) return entry
          branchChanged = true
          const pick = (key) => (Array.isArray(detail[key]) ? detail[key] : (Array.isArray(entry[key]) ? entry[key] : []))
          return {
            ...entry,
            tasks: pick('tasks'),
            sessions: pick('sessions'),
            documents: pick('documents'),
            decisions: pick('decisions'),
            evidence: pick('evidence'),
          }
        })
        if (!branchChanged) return branch
        changedAny = true
        return { ...branch, slices: nextSlices }
      })
      return changedAny ? merged : tree
    }

    /** Default expansion: the current stage. */
    function defaultExpandedKeys(tree, stages, projectStage) {
      const keys = new Set()
      const stage = currentStage(stages, projectStage) || (Array.isArray(tree) && tree[0] && tree[0].stage)
      if (stage) keys.add('stage:' + (stage.id || stage.key))
      return keys
    }

    /** Project headline counts: declared counts first, otherwise derived from the tree. */
    function projectCounts(snapshot) {
      const data = normalizeSnapshot(snapshot)
      const counted = collectTreeData(data.tree)
      const declared = data.counts || (data.project && data.project.counts) || {}
      if (declared.documents === undefined && declared.docs !== undefined) declared.documents = declared.docs
      const number = (value, fallback) => (Number.isFinite(value) ? value : fallback)
      const sliceCounts = data.tree.reduce((sum, branch) => {
        const slices = branch && Array.isArray(branch.slices) ? branch.slices : []
        return sum + slices.length
      }, 0)
      return {
        slices: number(declared.slices, sliceCounts),
        tasks: number(declared.tasks, counted.tasks.length),
        sessions: number(declared.sessions, data.sessions.length || counted.sessions.length),
        documents: number(declared.documents, counted.documents.length),
        pendingDecisions: number(declared.pendingDecisions, data.pendingDecisions.length),
        decisions: number(declared.decisions, counted.decisions.length),
        evidence: number(declared.evidence, counted.evidence.length),
      }
    }

    /**
     * v5：进度（唯一口径 = verified）。后端在 project.progress / snapshot.progress 里给，
     * 这里只做「形状兜底」——不在前端重算，否则前后端会给出两个进度数字。
     * 缺失时返回 undefined，前端回退到原来的计数卡（旧快照/旧客户端）。纯函数，可单测。
     */
    function projectProgress(snapshot) {
      const data = normalizeSnapshot(snapshot)
      const raw = data.progress || (data.project && data.project.progress)
      if (!raw || typeof raw !== 'object') return undefined
      const num = (value) => (Number.isFinite(Number(value)) ? Number(value) : 0)
      return {
        total: num(raw.total),
        verified: num(raw.verified),
        inFlight: num(raw.inFlight),
        blocked: num(raw.blocked),
        notStarted: num(raw.notStarted),
        doneUnverified: num(raw.doneUnverified),
        abandoned: num(raw.abandoned),
        percent: Math.max(0, Math.min(100, num(raw.percent))),
        basis: raw.basis || 'verified-only',
      }
    }

    /** Slices treated as currently in flight (open / active / in_progress). */
    function activeSlices(snapshot) {
      const data = normalizeSnapshot(snapshot)
      return collectTreeData(data.tree).slices.filter((slice) => {
        const status = String(slice.status || '').toLowerCase()
        return status === 'active' || status === 'open' || status === 'in_progress' || status === 'ongoing'
      })
    }

    /** Slice to show on the PM badge: the PM row slice first, else the first active slice. */
    function currentSliceOf(snapshot, pmRow) {
      const data = normalizeSnapshot(snapshot)
      const collected = collectTreeData(data.tree)
      const wanted = pmRow && pmRow.sliceId
      if (wanted) {
        const found = collected.slices.find((slice) => slice.id === wanted)
        if (found) return found
      }
      return activeSlices(data)[0]
    }

    /** Highest-seq event of a list, or undefined. */
    function latestEvent(events) {
      if (!Array.isArray(events) || events.length === 0) return undefined
      let best
      for (const event of events) {
        if (!event) continue
        if (best === undefined || Number(event.seq || 0) > Number(best.seq || 0)) best = event
      }
      return best
    }

    /** Merge event lists by seq (deduplicated), sorted ascending by seq. */
    function mergeEvents() {
      const bySeq = new Map()
      for (let index = 0; index < arguments.length; index += 1) {
        const list = arguments[index]
        if (!Array.isArray(list)) continue
        for (const event of list) {
          if (!event || !Number.isFinite(Number(event.seq))) continue
          const seq = Number(event.seq)
          if (!bySeq.has(seq)) bySeq.set(seq, event)
        }
      }
      return Array.from(bySeq.values()).sort((left, right) => Number(left.seq) - Number(right.seq))
    }

    /** Distinct roles present in events, for the timeline role filter. */
    function timelineRoleOptions(events) {
      const seen = new Set()
      if (Array.isArray(events)) {
        for (const event of events) {
          if (event && typeof event.role === 'string' && event.role !== '') seen.add(event.role)
        }
      }
      return Array.from(seen).sort()
    }

    /** Filter events by event category, role and stage (slice -> stage mapping). */
    function filterTimeline(events, filters, maps) {
      const list = Array.isArray(events) ? events : []
      const settings = filters || {}
      const stageMap = (maps && maps.stageBySlice) || new Map()
      return list.filter((event) => {
        if (!event) return false
        if (settings.category && settings.category !== 'all' && eventCategory(event.kind) !== settings.category) return false
        if (settings.role && settings.role !== 'all' && (event.role || '') !== settings.role) return false
        if (settings.stage && settings.stage !== 'all') {
          let stageKey = event.stage
          if (!stageKey && event.sliceId) stageKey = stageMap.get(event.sliceId)
          if (!stageKey && event.payload && typeof event.payload === 'object') stageKey = event.payload.stage
          if (stageKey !== settings.stage) return false
        }
        return true
      })
    }

    /** Detail line for one event: first useful payload field, else the subject id. */
    function eventDetail(event) {
      if (!event) return ''
      const payload = event.payload && typeof event.payload === 'object' ? event.payload : {}
      const fields = [
        'title', 'name', 'question', 'summary', 'reason', 'message', 'status', 'stage', 'gate',
        'kind', 'role', 'version', 'path', 'uri', 'command', 'resultSummary', 'to', 'from',
      ]
      for (const field of fields) {
        const value = payload[field]
        if (value === undefined || value === null || value === '') continue
        if (typeof value === 'object') return JSON.stringify(value)
        return String(value)
      }
      if (event.subjectType || event.subjectId) {
        return String(event.subjectType || '') + (event.subjectId ? ':' + String(event.subjectId) : '')
      }
      return ''
    }

    /** Actor label for one event: role, else session name (from the session map), else the raw id. */
    function eventActor(event, maps) {
      if (!event) return ''
      if (typeof event.role === 'string' && event.role !== '') return event.role
      const titles = (maps && maps.sessionTitles) || new Map()
      if (event.actorSession && titles.has(event.actorSession)) return titles.get(event.actorSession)
      return event.actorSession || ''
    }

    /** Localized date-time for UI (locale passed in so the function stays pure/testable). */
    function formatTime(value, lang) {
      if (value === undefined || value === null || value === '') return ''
      const date = value instanceof Date ? value : new Date(value)
      if (Number.isNaN(date.getTime())) return String(value)
      try {
        return new Intl.DateTimeFormat(lang || 'zh-CN', {
          month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false,
        }).format(date)
      } catch (error) {
        return date.toISOString()
      }
    }

    /** Localized full date-time (with year) for detail panes. */
    function formatFullTime(value, lang) {
      if (value === undefined || value === null || value === '') return ''
      const date = value instanceof Date ? value : new Date(value)
      if (Number.isNaN(date.getTime())) return String(value)
      try {
        return new Intl.DateTimeFormat(lang || 'zh-CN', {
          year: 'numeric', month: '2-digit', day: '2-digit',
          hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false,
        }).format(date)
      } catch (error) {
        return date.toISOString()
      }
    }

    /** Bounded single-line text for tables/cards. */
    function truncate(value, max) {
      const text = value === undefined || value === null ? '' : String(value)
      const limit = Number.isFinite(max) ? max : 120
      return text.length <= limit ? text : text.slice(0, Math.max(0, limit - 1)) + '…'
    }

    /** Normalize decision.options (array/object/JSON-string) into {value,label,description}. */
    function decisionOptions(decision) {
      if (!decision) return []
      let raw = decision.options
      if (typeof raw === 'string') {
        try {
          raw = JSON.parse(raw)
        } catch (error) {
          raw = []
        }
      }
      if (!Array.isArray(raw)) return []
      const letter = (index) => String.fromCharCode(65 + (index % 26))
      return raw.map((option, index) => {
        if (typeof option === 'string') return { value: letter(index), label: option, description: '' }
        if (option && typeof option === 'object') {
          const value = option.value !== undefined ? option.value : option.id !== undefined ? option.id : letter(index)
          const label = option.label !== undefined ? option.label
            : option.title !== undefined ? option.title
              : option.value !== undefined ? option.value
                : option.text !== undefined ? option.text : ''
          const description = option.description !== undefined ? option.description
            : option.detail !== undefined ? option.detail : ''
          return { value: String(value), label: String(label), description: String(description) }
        }
        return { value: String(index + 1), label: String(option), description: '' }
      })
    }

    /** Does this decision option equal the recommendation field? */
    function isRecommendedOption(option, recommended) {
      if (!option || recommended === undefined || recommended === null || recommended === '') return false
      const value = typeof recommended === 'object' ? JSON.stringify(recommended) : String(recommended)
      if (option.value === value || option.label === value) return true
      // recommended 在真实数据里是一整句（「扩展本项范围（理由：…）」），而选项 label 可能是
      // 它的前缀、也可能更长（「扩展本项范围，授权同时更新 docs/memory…」）。
      // 所以：两边都去掉括注，再看其中一方是否是另一方的前缀（双向）。
      const bare = (text) => String(text || '').split(/[（(]/)[0].trim()
      const label = bare(option.label)
      const rec = bare(value)
      if (label === '' || rec === '') return false
      const [shorter, longer] = label.length <= rec.length ? [label, rec] : [rec, label]
      // 太短的前缀（如「A」「修」）容易误配，要求至少 4 个字符。
      return shorter.length >= 4 && longer.startsWith(shorter)
    }

    /**
     * Which option should be pre-selected when the card opens: the recommendation if it
     * resolves to a real option, otherwise nothing. Never guesses — `undefined` means
     * "the human must choose", which is what makes "批准" unambiguous.
     */
    function defaultAnswerOf(decision, options) {
      if (!Array.isArray(options) || options.length === 0) return undefined
      const hit = options.find((option) => isRecommendedOption(option, decision && decision.recommended))
      return hit ? hit.value : undefined
    }

    /**
     * 服务端要求「二次确认（confirmed=true）」的集合 = 不可逆 **或** 高影响（含不可逆、发布/上线/范围/验收等文本判定）。
     * 旧收件箱过去只按 irreversible 判断，导致可逆但高影响的决策无论点几次确认都发 false → 409。
     */
    function decisionNeedsConfirmation(decision) {
      return !!(decision && (decision.irreversible === true || decision.highImpact === true))
    }

    /**
     * 旧文档账本 /decision 的 confirmed 取值：批准与驳回都要满足主账本守卫（高影响须 confirmed=true）。
     * 不可逆仍要求勾选专门的确认框；仅高影响（可逆）时，用户点的「确认批准/确认驳回」弹窗本身就是二次确认。
     * 普通决策保持 confirmed=false，不膨胀批准语义。
     */
    function legacyDecisionConfirmed(decision, irreversibleChecked) {
      if (!decisionNeedsConfirmation(decision)) return false
      if (decision && decision.irreversible === true) return irreversibleChecked === true
      return true
    }

    /** Sessions order: PM first, then active, then newest first. */
    function sortSessions(sessions) {
      const list = Array.isArray(sessions) ? sessions.slice() : []
      const rank = (row) => (row && row.kind === PM_ROLE ? 0 : row && row.status === 'active' ? 1 : 2)
      return list.sort((left, right) => {
        const byRank = rank(left) - rank(right)
        if (byRank !== 0) return byRank
        return String((right && right.startedAt) || '').localeCompare(String((left && left.startedAt) || ''))
      })
    }

    // ---------------------------------------------------------------------------------------------
    // Sidebar seats (方案 ①): the project dimension rides on the host's session rows.
    // These transforms are pure so the seat components stay render-only and node tests can
    // exercise them without React, a DOM, or a live hub.
    // ---------------------------------------------------------------------------------------------

    /** Stable empty index (a fresh Map per render would defeat the seat's memo reads). */
    const EMPTY_INDEX = new Map()

    /** Fallback hub so a seat stays renderable when a host passes no services (tests, previews). */
    const EMPTY_HUB_STATE = {
      version: 0,
      projects: { phase: 'idle', items: [], error: null },
      selectedRoot: null,
      snapshots: {},
      roots: {},
      focusRequest: null,
      sessionIndex: EMPTY_INDEX,
    }
    const EMPTY_HUB = {
      subscribe: () => () => {},
      getState: () => EMPTY_HUB_STATE,
      ensureProjects: () => undefined,
      ensureSnapshot: () => undefined,
      acquire: () => () => {},
      selectProject: () => undefined,
      refreshProjects: () => undefined,
      refreshSnapshot: () => undefined,
      requestFocus: () => 0,
      consumeFocus: () => undefined,
      dispose: () => undefined,
    }

    /** Add keys to an expanded-set (never mutates the input). */
    function withKeys(set, keys) {
      const next = new Set(set)
      for (const key of keys) if (typeof key === 'string' && key !== '') next.add(key)
      return next
    }

    /**
     * Locate one slice in the snapshot tree and build the left-tree row that selects it.
     * The row is the same shape flattenTree emits, so the panel can select it directly.
     */
    function sliceSelection(tree, sliceId) {
      if (!sliceId) return undefined
      const stages = Array.isArray(tree) ? tree : []
      for (const branch of stages) {
        const stage = branch && branch.stage
        if (!stage) continue
        const slices = Array.isArray(branch.slices) ? branch.slices : []
        for (const entry of slices) {
          const slice = entry && entry.slice
          if (!slice || slice.id !== sliceId) continue
          const stageId = stage.id || stage.key
          return {
            stageKey: stageId ? 'stage:' + String(stageId) : undefined,
            sliceKey: 'slice:' + String(slice.id),
            row: {
              key: 'slice:' + String(slice.id), kind: 'slice', depth: 1, stage, slice, node: slice,
              expandable: true, expanded: false,
              counts: entry.counts && typeof entry.counts === 'object' ? entry.counts : {},
            },
          }
        }
      }
      return undefined
    }

    /** Where a sidebar row's "locate" action should take the panel: its project + slice. */
    function focusTargetOf(entry) {
      if (!entry) return undefined
      if (!entry.sliceId) return undefined
      return { root: entry.root || null, sliceId: entry.sliceId }
    }

    /** Role vocabulary -> one glyph (host ROLE_WORDS; PM/subagent are row kinds, not roles). */
    const ROLE_INITIALS = { 产品: '产', UX: 'U', 架构: '架', 码农: '码', 测试: '测', 发布: '发', 复盘: '复' }

    /** One-glyph label for a Session row chip: role first, then the row kind. */
    function roleInitial(role, kind) {
      const text = typeof role === 'string' ? role.trim() : ''
      if (text !== '') {
        const mapped = ROLE_INITIALS[text]
        if (mapped !== undefined) return mapped
        const first = Array.from(text)[0]
        if (first === undefined) return ''
        return /[A-Za-z]/.test(first) ? first.toUpperCase() : first
      }
      if (kind === PM_ROLE) return 'P'
      if (kind === 'subagent') return '子'
      return ''
    }

    /** Chip tone: PM keeps the business accent; task roles stay neutral. */
    function roleTone(kind) {
      return kind === PM_ROLE ? 'pm' : 'neutral'
    }

    /** Roots worth indexing: registered, present on disk, initialized project runtimes. */
    function indexableRoots(projects) {
      const list = Array.isArray(projects) ? projects : []
      const roots = []
      for (const project of list) {
        if (!project || typeof project.root !== 'string' || project.root === '') continue
        if (project.exists === false || project.initialized === false) continue
        if (roots.indexOf(project.root) >= 0) continue
        roots.push(project.root)
      }
      return roots
    }

    /** The normalized snapshot of one project from hub state, or null while it loads. */
    function snapshotOf(state, project) {
      const root = project && project.root
      if (!root || !state || typeof state.snapshots !== 'object' || state.snapshots === null) return null
      const entry = state.snapshots[root]
      return entry && entry.data ? normalizeSnapshot(entry.data) : null
    }

    /** Pending decision count of one project: snapshot first, the projects list as a fallback. */
    function pendingDecisionsOf(state, project) {
      const snapshot = snapshotOf(state, project)
      if (snapshot) return snapshot.pendingDecisions.length
      const declared = Number(project && project.pendingDecisions)
      return Number.isFinite(declared) ? declared : 0
    }

    /**
     * dshSessionId -> project context, folded from the registered projects and their snapshots.
     * Read-only: the sidebar seats decorate a host Session row, they never own the list.
     */
    function buildSessionIndex(projects, snapshots) {
      const index = new Map()
      const list = Array.isArray(projects) ? projects : []
      const data = snapshots && typeof snapshots === 'object' ? snapshots : {}
      for (const root of indexableRoots(list)) {
        const project = list.find((item) => item && item.root === root)
        const entry = data[root]
        const snapshot = entry && entry.data ? normalizeSnapshot(entry.data) : null
        if (!snapshot) continue
        const stage = currentStage(snapshot.stages, snapshot.project && snapshot.project.stage)
        const titles = sliceTitleMap(snapshot.tree)
        const pending = snapshot.pendingDecisions.length
        const name = projectDisplayName(project) || projectDisplayName(snapshot.project)
        for (const row of snapshot.sessions) {
          if (!row || typeof row !== 'object') continue
          const sessionId = typeof row.dshSessionId === 'string' ? row.dshSessionId : ''
          if (sessionId === '') continue
          index.set(sessionId, {
            root,
            projectName: name,
            stage: stageLabel(stage) || stageText(snapshot.project && snapshot.project.stage),
            stageKey: (stage && (stage.key || stage.id)) || null,
            sliceId: typeof row.sliceId === 'string' ? row.sliceId : '',
            sliceTitle: row.sliceTitle || titles.get(row.sliceId) || '',
            role: typeof row.role === 'string' ? row.role : '',
            kind: typeof row.kind === 'string' ? row.kind : '',
            status: row.status,
            pendingDecisions: pending,
          })
        }
      }
      return index
    }

    /** Stage dropdown options for timeline filtering. */
    function timelineStageOptions(stages) {
      const list = Array.isArray(stages) ? stages : []
      return list
        .filter((stage) => stage && (stage.key || stage.id))
        .map((stage) => ({ value: stage.key || stage.id, label: stageLabel(stage) }))
    }

    /**
     * Normalize an unknown error into {code,status,message,issues,hints,busy}.
     *
     * v4：服务端现在会带回 issues（逐条问题）、hints（下一步动作）与 details（结构化原因）。
     * 面板如果只显示一句 message，人看到的仍然是「门禁失败」这种没有信息量的话，
     * 所以这里把这三块原样带出去，由 renderers 决定展示多少。
     */
    function errorInfo(error) {
      if (!error) return { code: 'UNKNOWN', status: 0, message: '', issues: [], hints: [], details: null }
      const source = error.error && typeof error.error === 'object' ? error.error : error
      const code = (source.code || error.code || 'UNKNOWN')
      const status = Number.isFinite(error.status) ? error.status : (Number.isFinite(source.status) ? source.status : 0)
      const message = source.message || error.message || ''
      const issues = Array.isArray(source.issues) ? source.issues : []
      const hints = Array.isArray(source.hints) ? source.hints : []
      const details = source.details && typeof source.details === 'object' ? source.details : null
      return { code: String(code), status, message: String(message), issues, hints, details }
    }

    /** Localized error copy; never renders raw keys. */
    function errorText(error, t) {
      const info = errorInfo(error)
      if (info.status === 401) return t('error.unauthorized')
      // 403 不只代表权限不足：控制面把缺少前置条件（如新 PM 没有主会话）也映射为 403。
      // 只有真正的权限拒绝才显示统一的“无权限”；有明确业务错误码/消息时必须如实展示，不能误导用户。
      const genericForbidden = !info.code || info.code === 'UNKNOWN' || info.code === 'PERMISSION_DENIED' || info.code === 'FORBIDDEN' || String(info.code).startsWith('HTTP_')
      if (info.status === 403 && genericForbidden) return t('error.forbidden')
      if (info.code === 'NETWORK') return t('error.network')
      if (info.status === 404 || info.code === 'NOT_FOUND') return t('error.notFound')
      const base = info.message || t('error.generic')
      const head = info.code && info.code !== 'UNKNOWN' && info.code !== 'HTTP' ? base + ' (' + t('error.code', { code: info.code }) + ')' : base
      // 建议的下一步也一并显示：门禁类错误如果只说「失败了」，人只能去翻日志。
      const hint = info.hints.length > 0 && info.hints[0] && info.hints[0].hint ? info.hints[0].hint : ''
      const issueCount = info.issues.length
      const suffix = (hint ? ' — ' + hint : '') + (issueCount > 0 ? ' [' + issueCount + ']' : '')
      return head + suffix
    }

    /** 错误明细行（面板展开时用）：issues 逐条 + details 关键字段，已做长度上限。 */
    function errorDetailLines(error) {
      const info = errorInfo(error)
      const lines = []
      for (const issue of info.issues.slice(0, 8)) {
        if (!issue || typeof issue !== 'object') continue
        const code = issue.code ? '[' + issue.code + ']' : ''
        const path = issue.path ? ' ' + issue.path : ''
        const message = issue.message ? ' — ' + String(issue.message).slice(0, 200) : ''
        lines.push(code + path + message)
      }
      if (info.details) {
        const keys = ['holder', 'epoch', 'presented', 'gate', 'stage', 'batchId', 'attempt', 'failureCode', 'reason', 'reasons', 'status', 'requestKey', 'expiresAt', 'renewable']
        for (const key of keys) {
          if (info.details[key] === undefined || info.details[key] === null) continue
          const value = typeof info.details[key] === 'object' ? JSON.stringify(info.details[key]) : String(info.details[key])
          lines.push(key + ': ' + value.slice(0, 320))
        }
      }
      return lines
    }

    // 用户先看懂“发生了什么、已有内容怎样、下一步做什么”；错误码与原始诊断只放在展开详情里。
    const ERROR_STORIES = {
      PM_STATUS_READ_FAILED: {
        title: '暂时无法确认当前 PM 的对话状态',
        what: '没有读到这个项目当前 PM 的主对话信息。',
        keep: '没有新建或改动任何会话，已有项目资料仍在。',
        next: '检查 DSH 连接后重试。',
      },
      BOT_SESSION_READ_FAILED: {
        title: '暂时无法确认这个 Bot 的对话状态',
        what: '没有读到主对话绑定信息。',
        keep: '没有新建或改动任何会话，已有项目资料仍在。',
        next: '检查 DSH 连接后重试；恢复前不会擅自新建第二个主对话。',
      },
      BOT_SESSION_CREATE_FAILED: {
        title: '主对话没有创建成功',
        what: 'DSH 没有确认这次会话创建。',
        keep: '本次没有绑定新对话；已有项目资料和旧对话记录仍在。',
        next: '稍后重试；如果刚遇到断网，先重新检查当前状态，不要连续点击创建。',
      },
      BOT_SESSION_RESERVE_FAILED: {
        title: '现在还不能创建主对话',
        what: '创建前的占位或成员校验没有通过。',
        keep: '没有调用宿主创建，也没有改动已有主对话。',
        next: '重试一次；如果仍失败，请查看技术详情并核对 Bot 是否仍是可用成员。',
      },
      BOT_SESSION_COMPLETE_FAILED: {
        title: '新对话已创建，但还没成功记为当前 Bot 的主对话',
        what: '绑定回写没有被确认，所以系统没有把这个新对话当作已打开的主对话。',
        keep: '请不要重复新建；已有项目资料和旧对话记录仍在。',
        next: '先重新检查当前状态；若仍异常，请运行对账核对本次创建凭据。',
      },
      BOT_SESSION_CONFLICT: {
        title: '发现了多个主对话绑定，系统已停止打开',
        what: '这个 Bot 同时对应不止一个主对话，无法安全判断该继续哪一个。',
        keep: '没有新建、改写或删除任何会话，已有记录仍在。',
        next: '请先运行对账或联系管理员确认唯一主对话，再重新打开。',
      },
      BOT_BINDING_INVALID: {
        title: '主对话绑定不完整，系统没有继续',
        what: '现有绑定缺少必要的会话信息。',
        keep: '没有新建或改动任何会话，已有记录仍在。',
        next: '请运行对账检查绑定；修复后再打开。',
      },
      BOT_RESERVATION_INVALID: {
        title: '主对话状态异常，系统没有创建新会话',
        what: '服务端返回的会话预留信息不完整。',
        keep: '没有调用宿主创建，也没有改动已有主对话。',
        next: '请重新检查当前状态；仍失败时运行对账或联系管理员。',
      },
      SPAWN_FAILED: {
        title: '任务会话没有启动成功',
        what: 'DSH 没有成功启动这次任务。',
        keep: '已有项目资料、文档和证据仍在；这次启动没有确认成功。',
        next: '检查 DSH 连接和工作区后，回到「交付 → 工作项与派单」重试或改派。',
      },
      WORKSPACE_UNCONFIRMED: {
        title: '任务工作区没有通过核验，启动已停止',
        what: '工作树路径、授权范围或 Git 状态未满足启动条件。',
        keep: '已有项目资料仍在；本次任务没有确认产生新成果。',
        next: '到「交付 → 工作项与派单」的高级详情核对工作树路径、授权范围与 Git 状态，修正后再试。',
      },
      HOST_START_UNKNOWN: {
        title: '暂时无法确认任务是否已经启动',
        what: '宿主没有给出明确的启动结果，系统保留了任务占位。',
        keep: '没有自动重派，避免重复执行；已有项目资料不受影响。',
        next: '在任务详情先点「重新核对宿主」；只有确认未启动才释放占用，再重试。',
      },
      HOST_CONFIRMED_PENDING: {
        title: '任务已经在 DSH 启动，但还没接上项目记录',
        what: '宿主已确认启动，关联信息回填中断。',
        keep: '任务可能已经在执行，占位仍保留；不会自动重派。',
        next: '先点「重新核对宿主」；确认宿主已启动后，再点「确认已启动，恢复关联」。核对本身不会改状态，无法确认时请不要新建第二个任务。',
      },
      HOST_RESTART: {
        title: 'DSH 重启后，任务会话中断了',
        what: '应用重启对账时发现这个任务已没有正在运行的会话。',
        keep: '已保存的文档、证据和项目记录仍在；中断时没来得及保存的输出无法确认保留。',
        next: '先查看任务当前结果与证据，确认没有在跑的任务后，再到「交付 → 工作项与派单」重试。',
      },
      HEARTBEAT_TIMEOUT: {
        title: '任务会话长时间没有响应，已中断',
        what: '会话心跳超时，系统停止把它当作正在执行。',
        keep: '已保存的文档、证据和项目记录仍在；未保存的输出无法确认保留。',
        next: '先查看任务结果与证据，再让 PM 安排重试；不要直接改原始会话。',
      },
      SUPERSEDED_UNREACHABLE: {
        title: '原任务会话已失联，已被中断',
        what: '系统无法再联系原来的执行会话。',
        keep: '已保存的文档、证据和项目记录仍在；未保存的输出无法确认保留。',
        next: '查看已有结果与证据，确认下一步后再让 PM 重试。',
      },
      INTERRUPTED: {
        title: '任务被中断了',
        what: '执行会话在完成前停止。',
        keep: '已保存的文档、证据和项目记录仍在；未保存的输出无法确认保留。',
        next: '查看任务结果与证据，确认没有在跑的任务后再重试。',
      },
      FAILED_UNSPECIFIED: {
        title: '任务没有完成',
        what: '执行会话以失败状态结束，但没有记录更具体的原因。',
        keep: '已写入的文档和证据不会自动删除。',
        next: '查看任务证据与详情，再让 PM 判断是否重试或改派。',
      },
      TASK_REPORTED_FAILED: {
        title: '任务报告失败',
        what: '执行方没有完成这次任务。',
        keep: '已写入的文档和证据不会自动删除，但这次任务不计入完成。',
        next: '查看任务证据和失败原因；确认后续步骤后再让 PM 重试或改派。',
      },
      QA_REJECTED: {
        title: '独立验收没有通过',
        what: '验收方拒绝了这次交付。',
        keep: '已有实现和证据保留，但不计入已验收。',
        next: '查看验收证据，让 PM 安排修复后再验收。',
      },
      BLOCKED_DEPENDENCY: {
        title: '任务被依赖阻塞',
        what: '所需的前置工作还没有完成。',
        keep: '已有记录保留；本次任务没有完成。',
        next: '查看阻塞原因，先处理依赖，再让 PM 继续。',
      },
      LEASE_ACQUIRE_FAILED: {
        title: '任务没有拿到执行占用，尚未开始',
        what: '同一工作项或资源正在被其他执行占用。',
        keep: '本次任务没有确认产生新成果。',
        next: '等当前占用释放或换一个工作项后再试。',
      },
      RELEASED_NOT_STARTED: {
        title: '已确认任务没有启动，本次占用已释放',
        what: '人工核对后释放了那次没有启动的派单。',
        keep: '旧记录和旧会话引用仍保留；这次没有产生新成果。',
        next: '确认工作项与负责人后，再发起一次新的派单。',
      },
      NETWORK: {
        title: '连接中断，操作结果还没有确认',
        what: '没有收到服务端的明确答复。',
        keep: '页面里已有的项目记录没有被删除；这次操作是否已写入尚未确认。',
        next: '检查连接后刷新当前状态，再决定是否重试。',
      },
    }

    /** 把异常翻译成用户可读且不过度承诺的说明。原始 message/code 仍由 UI 的展开详情呈现。 */
    function errorStory(error) {
      const info = errorInfo(error)
      const known = ERROR_STORIES[info.code]
      if (known) return Object.assign({ code: info.code, status: info.status }, known)
      if (info.status === 401) {
        return { code: info.code, status: info.status, title: '登录状态已失效', what: '当前页面无法再访问项目。', keep: '已有记录没有被删除。', next: '重新登录 DSH 后再试。' }
      }
      if (info.status === 403 && (!info.code || info.code === 'UNKNOWN' || info.code === 'PERMISSION_DENIED' || info.code === 'FORBIDDEN' || String(info.code).startsWith('HTTP_'))) {
        return { code: info.code, status: info.status, title: '当前身份不能执行这个操作', what: '服务端拒绝了这次操作。', keep: '原有记录没有被改动。', next: '换用有权限的项目成员或管理员账号后再试。' }
      }
      if (info.code === 'NETWORK' || (!info.status && /fetch|network|offline|timeout|连接/i.test(String(info.message || '')))) {
        return Object.assign({ code: info.code || 'NETWORK', status: info.status }, ERROR_STORIES.NETWORK)
      }
      return {
        code: info.code, status: info.status,
        title: '操作没有完成',
        what: info.message || '服务端没有完成这次操作。',
        keep: '页面里已有的项目记录没有被删除；这次操作是否已写入尚未确认。',
        next: '请重试并查看当前状态；如果仍失败，展开技术详情核对原因。',
      }
    }

    /** 会话失败/中断的用户说明（SessionsTab 与默认项目进展共用）。 */
    function sessionFailureStory(row) {
      if (!row || (row.status !== 'failed' && row.status !== 'interrupted')) return null
      const code = row.failureCode || (row.status === 'interrupted' ? 'INTERRUPTED' : 'FAILED_UNSPECIFIED')
      return errorStory({ code, message: row.failureDetail || '' })
    }

    /** 异常派单（unknown / host_confirmed）的用户说明。 */
    function abnormalDispatchStory(item) {
      if (!item) return null
      if (item.status === 'host_confirmed') return errorStory({ code: 'HOST_CONFIRMED_PENDING' })
      if (item.status === 'unknown') return errorStory({ code: 'HOST_START_UNKNOWN' })
      return errorStory({ code: item.errorCode || 'UNKNOWN', message: item.errorMessage || item.occupancyReason || '' })
    }

    /** 把控制面数据折叠成四类以用户为中心的状态，供默认消息页一屏查看。 */
    function projectPulse(data, norm) {
      const source = data && typeof data === 'object' ? data : {}
      const units = Array.isArray(source.units) ? source.units : []
      const runs = Array.isArray(source.runs) ? source.runs : []
      const workItems = Array.isArray(source.workItems) ? source.workItems : []
      const bots = Array.isArray(source.bots) ? source.bots : []
      const view = source.view && typeof source.view === 'object' ? source.view : {}
      const abnormal = Array.isArray(source.abnormalDispatches) ? source.abnormalDispatches : []
      const buckets = { attention: [], running: [], review: [], done: [] }
      const seen = new Set()
      const decisionSeen = new Set()
      const push = (bucket, item) => {
        if (!item || !item.id || seen.has(item.id)) return
        seen.add(item.id)
        buckets[bucket].push(item)
      }
      const botName = (id) => {
        const bot = bots.find((item) => item && item.id === id)
        return bot && (bot.displayName || bot.name) ? String(bot.displayName || bot.name) : (id || '项目成员')
      }
      const unitById = new Map(units.map((unit) => [String(unit.id || ''), unit]))
      const workById = new Map(workItems.map((item) => [String(item.id || ''), item]))
      const short = (text, max) => {
        const value = String(text === undefined || text === null ? '' : text).replace(/\s+/g, ' ').trim()
        const limit = max || 120
        return value.length > limit ? value.slice(0, limit - 1) + '…' : value
      }
      const runInfo = (run) => {
        const work = workById.get(String(run.workItemId || run.work_item_id || '')) || null
        return { work, title: work && work.title ? String(work.title) : '项目任务' }
      }
      const addDecision = (bucket, decision, projectDecision) => {
        if (!decision) return
        const id = String(decision.id || '')
        if (!id || decisionSeen.has(id)) return
        decisionSeen.add(id)
        const title = decision.title || decision.question || '有一项决定需要你确认'
        const detail = decision.consequences || decision.impact || decision.recommended
          ? short(decision.consequences || decision.impact || ('推荐：' + decision.recommended))
          : '查看影响后，由你批准或驳回。'
        push(bucket, {
          id: (projectDecision ? 'project-decision:' : 'control-decision:') + id,
          kind: 'decision', title: short(title, 100), detail,
          actionLabel: '去处理', page: projectDecision ? 'decisions' : 'review', tone: 'warn',
        })
      }
      // 1) 需要我处理：待拍板、异常/失败、阻塞与等待人工的任务。
      for (const decision of Array.isArray(view.decisionQueue) ? view.decisionQueue : []) addDecision('attention', decision, false)
      for (const decision of norm && Array.isArray(norm.pendingDecisions) ? norm.pendingDecisions : []) addDecision('attention', decision, true)
      for (const anomaly of Array.isArray(view.anomalies) ? view.anomalies : []) {
        if (!anomaly) continue
        push('attention', {
          id: 'anomaly:' + String(anomaly.id || anomaly.check || ''),
          kind: 'anomaly', title: short('需要核对：' + (anomaly.impact || anomaly.check || '状态异常'), 100),
          detail: short(anomaly.suggestion || '打开异常详情，确认影响后再标记已处理。'),
          actionLabel: '查看', page: 'review', tone: 'warn',
        })
      }
      for (const item of abnormal) {
        const story = abnormalDispatchStory(item)
        const work = item && item.workItemId ? workById.get(String(item.workItemId)) : null
        push('attention', {
          id: 'dispatch:' + String(item && (item.requestKey || item.id) || ''),
          kind: 'dispatch', title: short((work && work.title ? work.title + '：' : '') + story.title, 110),
          detail: story.next, actionLabel: '核对处理', page: 'dispatch', tone: 'warn',
          story,
        })
      }
      for (const ws of Array.isArray(source.orphanedWorkspaces) ? source.orphanedWorkspaces : []) {
        if (!ws || !ws.id) continue
        const folder = String(ws.path || '工作树').split(/[\\/]/).filter(Boolean).slice(-1)[0] || '工作树'
        push('attention', {
          id: 'orphan-workspace:' + String(ws.id), kind: 'orphan-workspace',
          title: short('工作树占用待确认：' + folder, 110),
          detail: '系统无法确认旧执行是否已停止，已保留写锁和工作树文件。到宿主确认旧执行停止后，才可人工释放占用。',
          actionLabel: '核对并恢复', page: 'dispatch', tone: 'warn',
        })
      }
      for (const item of Array.isArray(source.failedDispatches) ? source.failedDispatches : []) {
        if (!item || item.status !== 'failed') continue
        const story = errorStory({ code: item.errorCode || 'SPAWN_FAILED', message: item.errorMessage || '' })
        const label = item.workItemTitle || (workById.get(String(item.workItemId || '')) || {}).title || '项目任务'
        push('attention', {
          id: 'failed-dispatch:' + String(item.requestKey || item.id || ''),
          kind: 'failed-dispatch', title: short(label + '：派单失败 · ' + story.title, 120),
          detail: story.next + ' 失败记录已保留；可发起新尝试，旧记录不会被覆盖。',
          actionLabel: '查看失败记录', page: 'dispatch', tone: 'danger', story,
          requestKey: item.requestKey || '',
        })
      }
      for (const run of runs) {
        if (!run) continue
        const info = runInfo(run)
        if (run.status === 'failed' || run.status === 'interrupted') {
          const story = errorStory({ code: run.failureCode || (run.status === 'interrupted' ? 'INTERRUPTED' : 'FAILED_UNSPECIFIED'), message: run.failureDetail || '' })
          push('attention', { id: 'run:' + String(run.id), kind: 'run', title: short(info.title + '：' + story.title, 110), detail: story.next, actionLabel: '查看任务', page: 'dispatch', tone: 'danger', story })
        } else if (run.status === 'waiting_human' || run.status === 'paused') {
          push('attention', {
            id: 'run:' + String(run.id), kind: 'run', title: short(info.title + '：任务在等你处理', 110),
            detail: '打开任务查看它在等待什么，处理后继续。', actionLabel: '查看任务', page: 'dispatch', tone: 'warn',
          })
        } else if (['queued', 'claimed', 'running'].includes(run.status)) {
          push('running', {
            id: 'run:' + String(run.id), kind: 'run', title: short(info.title, 100),
            detail: botName(run.botId || run.ownerBotId) + ' 正在处理' + (run.status === 'queued' ? '（排队中）' : run.status === 'claimed' ? '（已领取）' : ''),
            actionLabel: '查看进度', page: 'dispatch', tone: 'busy',
          })
        }
      }
      for (const session of norm && Array.isArray(norm.sessions) ? norm.sessions : []) {
        if (!session || (session.status !== 'failed' && session.status !== 'interrupted')) continue
        const story = sessionFailureStory(session)
        push('attention', {
          id: 'session:' + String(session.id || session.dshSessionId || ''),
          kind: 'session', title: short('执行中断：' + (session.name || '任务会话') + ' · ' + story.title, 110),
          detail: story.next, actionLabel: '查看恢复方法', page: 'sessions', tone: 'danger', story,
        })
      }
      for (const unit of units) {
        if (!unit) continue
        const state = unit.state && typeof unit.state === 'object' ? unit.state : {}
        const verification = unit.effectiveVerification || state.verification || 'unknown'
        const implementation = state.implementation || 'pending'
        const unitId = String(unit.id || '')
        const unitWork = workItems.filter((item) => item && item.deliveryUnitId === unitId)
        const unitRuns = runs.filter((run) => {
          if (!run) return false
          if (run.deliveryUnitId && run.deliveryUnitId === unitId) return true
          const work = workById.get(String(run.workItemId || run.work_item_id || ''))
          return Boolean(work && work.deliveryUnitId === unitId)
        })
        const hasActiveRun = unitRuns.some((run) => ['queued', 'claimed', 'running'].includes(run.status))
        const workDelivered = unitWork.some((item) => ['done', 'review', 'in_review', 'completed', 'verified'].includes(String(item.status || '').toLowerCase()))
        const runDelivered = unitRuns.some((run) => ['succeeded', 'completed', 'done'].includes(String(run.status || '').toLowerCase()))
        if (verification === 'passed') {
          push('done', {
            id: 'unit:' + unitId, kind: 'unit', title: short(unit.title || unitId || '交付单元', 100),
            detail: '已通过独立验收' + (unit.verifiedBy ? ' · 验收人 ' + unit.verifiedBy : ''),
            actionLabel: '查看结果', page: 'control', tone: 'success',
          })
        } else if (verification === 'rejected' || verification === 'stale' || implementation === 'blocked' || state.integration === 'conflict' || state.release === 'rolled_back') {
          const code = verification === 'rejected' ? 'QA_REJECTED' : verification === 'stale' ? 'STALE_EVIDENCE' : implementation === 'blocked' ? 'UNIT_BLOCKED' : 'UNIT_CONFLICT'
          const story = verification === 'rejected' ? errorStory({ code: 'QA_REJECTED' }) : {
            title: verification === 'stale' ? '验收证据已失效，需要重新处理' : implementation === 'blocked' ? '这项工作被阻塞了' : '交付或发布遇到了问题',
            what: verification === 'stale' ? '支撑验收的上下文已经变化，旧验收不再计入当前进度。' : implementation === 'blocked' ? '负责人报告当前无法继续。' : '合入、发布或回滚状态需要人工确认。',
            keep: '已有记录和证据保留，但不会按“已完成”展示。',
            next: '打开交付单元查看原因，让 PM 确认修复或重试。',
          }
          push('attention', {
            id: 'unit:' + unitId, kind: 'unit', title: short((unit.title || unitId || '交付单元') + '：' + story.title, 110),
            detail: story.next, actionLabel: '查看并处理', page: 'control', tone: 'warn', story,
          })
        } else if (workDelivered || runDelivered || implementation === 'complete') {
          push('review', {
            id: 'unit:' + unitId, kind: 'unit', title: short(unit.title || unitId || '交付单元', 100),
            detail: '实现已交付，等待独立验收；验收通过前不计入进度。',
            actionLabel: '查看验收', page: 'control', tone: 'warn',
          })
        } else if (implementation === 'active' && !hasActiveRun) {
          push('running', {
            id: 'unit:' + unitId, kind: 'unit', title: short(unit.title || unitId || '交付单元', 100),
            detail: '正在实现中。', actionLabel: '查看进度', page: 'control', tone: 'busy',
          })
        }
      }
      return {
        buckets,
        counts: { attention: buckets.attention.length, running: buckets.running.length, review: buckets.review.length, done: buckets.done.length },
        total: buckets.attention.length + buckets.running.length + buckets.review.length + buckets.done.length,
      }
    }

    /** Project choice list for the switcher: initialized projects first, then by title. */
    function projectChoices(projects) {
      const list = Array.isArray(projects) ? projects.slice() : []
      return list.sort((left, right) => {
        if (!!left.initialized !== !!right.initialized) return left.initialized ? -1 : 1
        return String(projectDisplayName(left)).localeCompare(String(projectDisplayName(right)))
      })
    }

    /** Pick a default project: current selection, session cwd, an initialized project, else the first. */
    function pickDefaultProject(projects, selectedRoot, cwd) {
      if (!Array.isArray(projects) || projects.length === 0) return undefined
      if (selectedRoot) {
        const current = projects.find((project) => samePath(project.root, selectedRoot))
        if (current) return current
      }
      const byCwd = matchProjectByCwd(projects, cwd)
      if (byCwd) return byCwd
      return projects.find((project) => project.exists && project.initialized)
        || projects.find((project) => project.exists)
        || projects[0]
    }

    /**
     * Parse DB document content into safe render blocks (never HTML): headings, paragraphs,
     * list items, quote lines, fenced code and horizontal rules. Long inputs are capped.
     */
    function parseDocContent(content) {
      const source = String(content === undefined || content === null ? '' : content)
      const text = source.length > MAX_DOC_BLOCK * 50 ? source.slice(0, MAX_DOC_BLOCK * 50) : source
      const lines = text.replace(/\r\n?/g, '\n').split('\n')
      const blocks = []
      const paragraph = []
      let code = null
      const flushParagraph = () => {
        if (paragraph.length > 0) {
          blocks.push({ type: 'p', text: paragraph.join('\n') })
          paragraph.length = 0
        }
      }
      for (const line of lines) {
        if (code !== null) {
          if (/^\s*```/.test(line)) {
            blocks.push({ type: 'code', text: code.lines.join('\n'), lang: code.lang })
            code = null
          } else {
            code.lines.push(line)
          }
          continue
        }
        const fence = line.match(/^\s*```\s*([A-Za-z0-9_+#.-]*)\s*$/)
        if (fence) {
          flushParagraph()
          code = { lang: fence[1] || '', lines: [] }
          continue
        }
        const heading = line.match(/^(#{1,6})\s+(.*)$/)
        if (heading) {
          flushParagraph()
          blocks.push({ type: 'h' + Math.min(3, heading[1].length), text: heading[2] })
          continue
        }
        if (/^\s*>\s?/.test(line)) {
          flushParagraph()
          blocks.push({ type: 'quote', text: line.replace(/^\s*>\s?/, '') })
          continue
        }
        const listItem = line.match(/^\s*(?:[-*+]|\d+[.)])\s+(.*)$/)
        if (listItem) {
          flushParagraph()
          blocks.push({ type: 'li', text: listItem[1] })
          continue
        }
        if (/^\s*([-*_])\1{2,}\s*$/.test(line)) {
          flushParagraph()
          blocks.push({ type: 'hr' })
          continue
        }
        if (line.trim() === '') {
          flushParagraph()
          continue
        }
        paragraph.push(line)
      }
      if (code !== null) blocks.push({ type: 'code', text: code.lines.join('\n'), lang: code.lang })
      flushParagraph()
      if (blocks.length === 0) blocks.push({ type: 'p', text: '' })
      return blocks
    }

    /** Session kind -> copy key (PM / task / subagent / other). */
    function sessionKindKey(kind) {
      if (kind === 'pm') return 'sessions.kind.pm'
      if (kind === 'task') return 'sessions.kind.task'
      if (kind === 'qa') return 'sessions.kind.qa'
      if (kind === 'subagent') return 'sessions.kind.subagent'
      return 'sessions.kind.other'
    }

    /** Find the first document referenced by a session handoff id. */
    function findDocumentById(tree, documentId) {
      if (!documentId) return undefined
      return collectTreeData(tree).documents.find((doc) => doc.id === documentId)
    }

    /** Aggregate stage counts for the overview: slices and open slices per stage key. */
    function stageProgress(tree) {
      const result = new Map()
      const stages = Array.isArray(tree) ? tree : []
      for (const branch of stages) {
        const stage = branch && branch.stage
        if (!stage) continue
        const key = stage.key || stage.id
        const slices = Array.isArray(branch.slices) ? branch.slices : []
        const active = slices.filter((entry) => {
          const slice = entry && entry.slice
          const status = String((slice && slice.status) || '').toLowerCase()
          return status === 'active' || status === 'open' || status === 'in_progress'
        }).length
        result.set(key, { total: slices.length, active })
      }
      return result
    }

    /**
     * Resolve one Bot's main-session binding from the Control Room read model.
     * Multiple active rows are a conflict, never an invitation to pick one or create another.
     */
    function resolveBotBinding(botSessions, botId) {
      if (!Array.isArray(botSessions)) return { ok: false, reason: 'invalid-read' }
      const wanted = String(botId || '')
      const matches = botSessions.filter((row) => row && String(row.botId || '') === wanted)
      if (matches.length === 0) return { ok: true, state: 'unbound', session: null }
      if (matches.length > 1) return { ok: false, reason: 'multiple-active', sessions: matches }
      const row = matches[0]
      if (typeof row.dshSessionId !== 'string' || row.dshSessionId === '') {
        return { ok: true, state: 'invalid-binding', session: row }
      }
      return { ok: true, state: 'bound', session: row }
    }

    /** P0 自动派单 payload：不含任何指定成员字段，也不由面板写死项目归属。 */
    function autoDispatchPayload(draft) {
      const input = draft || {}
      const workItem = input.workItem || {}
      const unitId = String(input.deliveryUnitId || '').trim()
      const workItemId = String(input.workItemId || '').trim()
      const sessionId = String(input.sessionId || '').trim()
      return {
        mode: 'auto',
        deliveryUnitId: unitId,
        workItemId,
        taskType: workItem.type || 'implement',
        risk: input.risk || 'quick',
        dshSessionId: sessionId,
        idempotencyKey: input.idempotencyKey || ('ui-' + unitId + '-' + workItemId + '-' + sessionId),
      }
    }

    /**
     * I2 统一派单 payload：模式、工作项、风险、请求键；direct 才带 targetBotId。
     * 不收集 DSH Session ID，不写死 projectId；真实会话由宿主启动后回填。
     */
    function unifiedDispatchPayload(draft) {
      const input = draft || {}
      const workItem = input.workItem || {}
      const unitId = String(input.deliveryUnitId || '').trim()
      const workItemId = String(input.workItemId || '').trim()
      const risk = input.risk || 'standard'
      const mode = input.mode === 'direct' ? 'direct' : 'auto'
      const targetBotId = mode === 'direct' ? String(input.targetBotId || '').trim() : ''
      const payload = {
        mode, deliveryUnitId: unitId, workItemId, taskType: workItem.type || input.taskType || 'implement', risk,
        requestKey: input.requestKey || ('ui:' + unitId + ':' + workItemId + ':' + mode + ':' + (targetBotId || 'auto') + ':' + risk),
      }
      if (mode === 'direct') payload.targetBotId = targetBotId
      if (input.action) payload.action = input.action
      if (input.brief) payload.brief = input.brief
      if (input.provider) payload.provider = input.provider
      if (input.model) payload.model = input.model
      if (input.retryOf) payload.retryOf = String(input.retryOf)
      return payload
    }

    /** 每次显式派单都是独立 attempt；同一次尝试的重复点击复用同一个 requestKey，失败后的新尝试关联 retryOf。 */
    function newDispatchAttempt(draft, retryOf) {
      const base = unifiedDispatchPayload(Object.assign({}, draft || {}, { requestKey: undefined, retryOf: undefined })).requestKey
      const nonce = Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 8)
      return { requestKey: base + ':try:' + nonce, retryOf: retryOf ? String(retryOf) : undefined }
    }

    /** Submit either auto or direct through the same panel gateway; the displayed owner is always the server response. */
    async function submitUnifiedDispatch(act, draft) {
      const input = draft || {}
      const task = unifiedDispatchPayload(input)
      if (!task.deliveryUnitId || !task.workItemId) return null
      if (task.mode === 'direct' && !task.targetBotId) return null
      const result = await act({ action: 'dispatch', task })
      if (!result || result.ok === false) return null
      const view = describeDispatchOutcome(result, input.bots)
      if (!view) return null
      return Object.assign({
        workItemId: task.workItemId, mode: task.mode, targetBotId: task.targetBotId || null,
        created: result.created === false ? false : result.run ? true : false,
        runId: result.run && result.run.id ? result.run.id : null,
        assignmentId: result.assignment && result.assignment.id ? result.assignment.id : null,
        dshSessionId: result.run && result.run.dshSessionId ? result.run.dshSessionId : null,
      }, view)
    }

    /** Turn the dispatch response into the owner the user actually sees; never infer from local ranking. */
    function describeDispatchOutcome(result, bots) {
      if (!result || typeof result !== 'object') return null
      const chosen = result.chosen && typeof result.chosen === 'object' ? result.chosen : null
      const botId = chosen && typeof chosen.botId === 'string' && chosen.botId !== '' ? chosen.botId : null
      if (!botId) {
        return { botId: null, label: '', text: '服务端没有返回实际负责人；请勿视为已指派。', tone: 'warn' }
      }
      const bot = (Array.isArray(bots) ? bots : []).find((item) => item && item.id === botId)
      const name = bot && (bot.displayName || bot.name) ? String(bot.displayName || bot.name) : ''
      const label = name && name !== botId ? name + '（' + botId + '）' : botId
      // 只有服务端返回了本次 Run 才能说“已进入执行”；仅选到负责人时不应显示成功色。
      if (!result.run || !(result.run.id || result.run.runId)) {
        return { botId, label, text: '已选定负责人：' + label + '；尚未确认执行已启动，请勿视为已开始。', tone: 'warn' }
      }
      const prefix = result.created === false ? '该请求此前已派单，实际负责人：' : '实际负责人：'
      return { botId, label, text: prefix + label, tone: 'success' }
    }

    /** Submit an auto-only dispatch through the page's action gateway and normalize what is shown. */
    async function submitAutoDispatch(act, draft) {
      const input = draft || {}
      const task = autoDispatchPayload(input)
      const result = await act({ action: 'dispatch', task })
      if (!result || result.ok === false) return null
      const view = describeDispatchOutcome(result, input.bots)
      if (!view) return null
      return Object.assign({
        workItemId: task.workItemId,
        created: result.created !== false,
        runId: result.run && result.run.id ? result.run.id : null,
      }, view)
    }

    /**
     * I3 消息目录：当前项目的 PM Bot 永远置顶，其余 Bot 只出现一次；
     * 旧 PM 尚未映射时用快照里的 norm.pm.botId 补一条合成身份（不写库、不新建会话）。
     */
    function messageDirectory(data, norm, projectId) {
      const bots = data && Array.isArray(data.bots) ? data.bots : []
      const appointments = data && Array.isArray(data.appointments) ? data.appointments : []
      const active = appointments.filter((item) => item && item.status === 'active')
      const sessions = data && Array.isArray(data.botSessions) ? data.botSessions : []
      const pmBotId = norm && norm.pm && norm.pm.botId ? norm.pm.botId : null
      const rows = bots.filter((bot) => bot && (bot.projectMember !== false || active.some((a) => a.botId === bot.id))).map((bot) => {
        const roles = active.filter((a) => a.botId === bot.id).map((a) => a.role)
        let matches = sessions.filter((s) => s && s.botId === bot.id)
        if (matches.length === 0 && pmBotId === bot.id && norm && norm.pm && norm.pm.dshSessionId) matches = [{ dshSessionId: norm.pm.dshSessionId }]
        const state = matches.length === 0 ? 'unbound' : matches.length > 1 ? 'conflict' : 'bound'
        return {
          id: bot.id, displayName: bot.displayName || bot.id, status: bot.status || 'active',
          roles, isPm: roles.includes('PM'), sessionState: state,
          dshSessionId: matches.length === 1 ? matches[0].dshSessionId : null,
          source: bot.source || 'project', legacy: bot.source === 'legacy-pm',
        }
      })
      if (!rows.some((row) => row.isPm)) {
        const appt = active.find((a) => a.role === 'PM')
        const hasPmHistory = appointments.some((item) => item && item.role === 'PM')
        // 只有完全没有任职记录时才允许用旧快照作只读兼容；有过任职但当前无 active 时不能回填旧 PM。
        const fallbackId = appt ? appt.botId : (hasPmHistory ? null : pmBotId)
        if (fallbackId) {
          const matches = sessions.filter((s) => s && s.botId === fallbackId)
          const fromSnapshot = !appt && norm && norm.pm && norm.pm.dshSessionId ? [{ dshSessionId: norm.pm.dshSessionId }] : matches
          rows.push({
            id: fallbackId, displayName: '项目经理', status: 'active', roles: ['PM'], isPm: true,
            sessionState: fromSnapshot.length === 0 ? 'unbound' : fromSnapshot.length > 1 ? 'conflict' : 'bound',
            dshSessionId: fromSnapshot.length === 1 ? fromSnapshot[0].dshSessionId : null, source: 'legacy-pm', legacy: true,
          })
        }
      }
      const seen = new Set()
      return rows.filter((row) => { if (seen.has(row.id)) return false; seen.add(row.id); return true })
        .sort((a, b) => Number(b.isPm) - Number(a.isPm) || String(a.displayName).localeCompare(String(b.displayName)))
    }

    /** I3 设置草稿转换：只发送宿主实际读取的字段，稳定 botId 不在可编辑 payload 里。 */
    function botSettingsDraft(bot) {
      const source = bot || {}
      const config = source.config && typeof source.config === 'object' ? source.config : source
      const caps = Array.isArray(source.capabilities) ? source.capabilities : Array.isArray(config.capabilities) ? config.capabilities : []
      const primary = caps[0] || {}
      const plan = source.modelPlan && typeof source.modelPlan === 'object' ? source.modelPlan : (config.modelPlan || {})
      const policy = source.globalPolicy && typeof source.globalPolicy === 'object' ? source.globalPolicy : (config.globalPolicy || {})
      return {
        botId: source.id || source.botId || '', displayName: source.displayName || source.id || '',
        rolePrompt: source.rolePrompt !== undefined ? source.rolePrompt : (config.rolePrompt || ''),
        provider: plan.provider || plan.providerId || '', model: plan.model || plan.modelId || '', reasoningEffort: plan.reasoningEffort || '',
        domain: primary.domain || 'general', taskTypes: Array.isArray(primary.taskTypes) ? primary.taskTypes.join(', ') : '',
        maxRisk: primary.maxRisk || 'standard', tools: Array.isArray(primary.tools) ? primary.tools.join(', ') : '*',
        deniedTools: Array.isArray(policy.deniedTools) ? policy.deniedTools.join(', ') : '',
        status: source.status || 'active',
      }
    }

    /** I3 保存 Bot 设置：校验并构造 update-bot 的 profile；模型必须成对给出。 */
    function buildBotSettingsProfile(draft) {
      const value = draft || {}
      const botId = String(value.botId || '').trim()
      if (!botId) return { ok: false, error: '缺少 Bot ID' }
      const displayName = String(value.displayName || '').trim()
      if (!displayName) return { ok: false, error: '显示名不能为空' }
      const split = (text) => String(text || '').split(',').map((item) => item.trim()).filter(Boolean)
      const provider = String(value.provider || '').trim()
      const model = String(value.model || '').trim()
      if ((provider && !model) || (!provider && model)) return { ok: false, error: '供应商与模型必须成对填写' }
      const tools = split(value.tools)
      const taskTypes = split(value.taskTypes)
      const deniedTools = split(value.deniedTools)
      const modelPlan = provider || model ? { provider, model, ...(value.reasoningEffort ? { reasoningEffort: String(value.reasoningEffort).trim() } : {}) } : {}
      return {
        ok: true, profile: {
          displayName, rolePrompt: String(value.rolePrompt || ''), modelPlan, status: value.status === 'disabled' ? 'disabled' : 'active',
          capabilities: [{ domain: String(value.domain || '').trim() || 'general', taskTypes: taskTypes.length ? taskTypes : ['implement'], tools: tools.length ? tools : ['*'], maxRisk: ['quick', 'standard', 'strict'].includes(value.maxRisk) ? value.maxRisk : 'standard' }],
          globalPolicy: { ...(deniedTools.length ? { deniedTools } : {}) },
        },
      }
    }

    /** Test seam: every pure transform worth exercising without a browser. */
    const PURE = {
      interpolate, normalizePath, samePath, matchProjectByCwd, matchProjectByWorkspace,
      projectDisplayName, findPMSession, isPMSessionRow, sessionPreset, normalizeSnapshot,
      normalizeProjects, eventCategory, findStage, currentStage, stageLabel, toneOfStatus,
      statusLabel, eventLabel, docTypeLabel, healthLabel, collectTreeData, stageBySliceMap,
      sliceTitleMap, sessionTitleMap, flattenTree, defaultExpandedKeys, projectCounts, projectProgress,
      activeSlices, currentSliceOf, latestEvent, mergeEvents, timelineRoleOptions, filterTimeline,
      eventDetail, eventActor, formatTime, formatFullTime, truncate, decisionOptions,
      isRecommendedOption, sortSessions, timelineStageOptions, errorInfo, errorText, errorDetailLines,
      projectChoices, pickDefaultProject, parseDocContent, sessionKindKey, findDocumentById,
      stageProgress, statusKey, eventKindKey, docTypeKey, hasCopy,
      roleInitial, roleTone, indexableRoots, snapshotOf, pendingDecisionsOf, buildSessionIndex, stageText,
      withKeys, sliceSelection, focusTargetOf,
      // 仪表盘树的计数口径（2026-12-09 修复：分组行走 counts 而不是空数组长度）
      countsSummary, countsSummaryTitle, mergeSliceDetails, livenessOfSession, sessionUsageRows, channelUsageRows, formatCount,
      isRecommendedOption, defaultAnswerOf, decisionOptions, decisionNeedsConfirmation, legacyDecisionConfirmed,
      resolveBotBinding, autoDispatchPayload, unifiedDispatchPayload, describeDispatchOutcome, submitAutoDispatch, submitUnifiedDispatch,
      messageDirectory, botSettingsDraft, buildBotSettingsProfile, projectPmState,
      errorStory, sessionFailureStory, abnormalDispatchStory, projectPulse, newDispatchAttempt,
    }





    
    // =============================================================================================
    // HTTP client for /project-workbench/api (same-origin cookies; JSON errors normalized).
    // =============================================================================================
    class ApiError extends Error {
      constructor(code, message, status, extra) {
        super(message || code)
        this.name = 'ApiError'
        this.code = code || 'UNKNOWN'
        this.status = Number.isFinite(status) ? status : 0
        if (extra && typeof extra === 'object') {
          // 保留服务端给出的可操作信息，供 ErrorBanner 的“查看技术详情”使用；不丢 hints/issues/details。
          if (Array.isArray(extra.issues)) this.issues = extra.issues
          if (Array.isArray(extra.hints)) this.hints = extra.hints
          if (extra.details && typeof extra.details === 'object') this.details = extra.details
          if (extra.plan && typeof extra.plan === 'object') this.plan = extra.plan
        }
      }
    }

    function queryString(params) {
      const parts = []
      const source = params || {}
      for (const key of Object.keys(source)) {
        const value = source[key]
        if (value === undefined || value === null || value === '') continue
        parts.push(encodeURIComponent(key) + '=' + encodeURIComponent(String(value)))
      }
      return parts.length > 0 ? '?' + parts.join('&') : ''
    }

    async function requestJson(path, options) {
      const settings = options || {}
      let response
      try {
        response = await fetch(API_BASE + path, {
          method: settings.method || 'GET',
          credentials: 'same-origin',
          headers: settings.body === undefined ? undefined : { 'content-type': 'application/json' },
          body: settings.body === undefined ? undefined : JSON.stringify(settings.body),
          signal: settings.signal,
        })
      } catch (error) {
        if (error && error.name === 'AbortError') throw error
        throw new ApiError('NETWORK', error && error.message ? error.message : 'network request failed')
      }
      let text = ''
      try {
        text = await response.text()
      } catch (error) {
        text = ''
      }
      let data = null
      if (text !== '') {
        try {
          data = JSON.parse(text)
        } catch (error) {
          data = null
        }
      }
      if (!response.ok || (data && data.error)) {
        const payload = data && data.error && typeof data.error === 'object' ? data.error : {}
        const code = payload.code || 'HTTP_' + String(response.status)
        const message = payload.message || response.statusText || ('HTTP ' + String(response.status))
        throw new ApiError(code, message, response.status, payload)
      }
      return data === null ? {} : data
    }

    /** One API client per plugin instance; every call names the project root explicitly. */
    function createApi() {
      return {
        projects: () => requestJson('/projects'),
        snapshot: (root) => requestJson('/snapshot' + queryString({ root })),
        slice: (root, id) => requestJson('/slice' + queryString({ root, id })),
        doc: (root, id, version) => requestJson('/doc' + queryString({ root, id, version })),
        timeline: (root, options) => requestJson('/timeline' + queryString({
          root,
          after: options && options.after,
          limit: options && options.limit,
          kinds: options && options.kinds,
        })),
        init: (root) => requestJson('/init', { method: 'POST', body: { root } }),
        decision: (payload) => requestJson('/decision', { method: 'POST', body: payload }),
        replayExports: (payload) => requestJson('/exports/replay', { method: 'POST', body: payload }),
        pm: (root, dshSessionId) => requestJson('/pm', { method: 'POST', body: { root, dshSessionId } }),
        // ADR-0005 §2.5：面板「交接换人」按钮 —— 只写交接，归档发生在新 PM 绑定时。
        rotatePm: (payload) => requestJson('/rotate-pm', { method: 'POST', body: payload }),
        // ADR-0007：项目指令（用户在面板直接维护，不依赖模型记得）。
        notes: (payload) => requestJson('/notes', { method: 'POST', body: payload }),
        // ADR-0009 §9：Bot 记忆（面板人入口）。
        botMemory: (root, params) => requestJson('/bot-memory' + queryString(Object.assign({ root }, params || {}))),
        botMemoryWrite: (payload) => requestJson('/bot-memory', { method: 'POST', body: payload }),
        // ADR-0009 §11：工程控制平面。
        controlRoom: (root) => requestJson('/control-room' + queryString({ root })),
        anomalies: (root, status) => requestJson('/anomalies' + queryString({ root, status })),
        deliveries: (root) => requestJson('/deliveries' + queryString({ root })),
        control: (payload) => requestJson('/control', { method: 'POST', body: payload }),
      }
    }

    // =============================================================================================
    // Observable hub shared by the panel and the two PM session seats. One snapshot fetch and one
    // EventSource per project root, reference counted; SSE 'change' reloads the snapshot (no polling).
    // =============================================================================================
    // ADR-0005 §2.7：点「交接换人」后等 PM 写交接的最长时间。
    const ROTATE_WAIT_MS = 3 * 60 * 1000
    const SSE_CLOSE_LINGER_MS = 1500
    const SSE_REFRESH_DEBOUNCE_MS = 120

    function createHub(api) {
      let state = {
        version: 0,
        projects: { phase: 'idle', items: [], error: null },
        selectedRoot: null,
        snapshots: {},
        roots: {},
        /** Arm-once request for the panel to reveal one slice (sidebar "locate" buttons). */
        focusRequest: null,
        /** Derived read-only view for the sidebar seats (see publish). Never mutated in place. */
        sessionIndex: new Map(),
      }
      const listeners = new Set()
      const snapshotRequests = new Map()
      const closeTimers = new Map()
      const changeTimers = new Map()
      let projectsRequest = null
      let disposed = false

      function publish(patch) {
        if (disposed) return
        const next = Object.assign({}, state, patch, { version: state.version + 1 })
        // Derived, read-only view for the sidebar seats: dshSessionId -> project context.
        // Recomputed here (not per render) so every seat shares one Map identity per publish, and
        // skipped entirely when neither input reference moved (selectProject, root ref counts).
        next.sessionIndex = next.projects.items === state.projects.items && next.snapshots === state.snapshots
          ? state.sessionIndex
          : buildSessionIndex(next.projects.items, next.snapshots)
        state = next
        for (const listener of Array.from(listeners)) {
          try {
            listener()
          } catch (error) {
            // A listener owns its own render errors; never let one block the others.
          }
        }
      }
      function subscribe(listener) {
        listeners.add(listener)
        return () => {
          listeners.delete(listener)
        }
      }
      function getState() {
        return state
      }
      function mergeSnapshot(root, patch) {
        const previous = state.snapshots[root]
        publish({
          snapshots: Object.assign({}, state.snapshots, {
            [root]: Object.assign({ phase: 'idle', data: null, error: null, revision: null, updatedAt: 0 }, previous, patch),
          }),
        })
      }
      function updateRoot(root, patch) {
        const previous = state.roots[root] || { refs: 0, status: 'idle' }
        publish({ roots: Object.assign({}, state.roots, { [root]: Object.assign({}, previous, patch) }) })
      }

      async function ensureProjects(force) {
        if (disposed) return undefined
        if (projectsRequest !== null) return projectsRequest
        if (!force && state.projects.phase === 'ready') return undefined
        publish({ projects: Object.assign({}, state.projects, { phase: 'loading', error: null }) })
        projectsRequest = (async () => {
          try {
            const data = await api.projects()
            if (disposed) return
            publish({ projects: { phase: 'ready', items: normalizeProjects(data), error: null } })
          } catch (error) {
            if (disposed) return
            publish({ projects: { phase: 'error', items: state.projects.items, error: errorInfo(error) } })
          } finally {
            projectsRequest = null
          }
        })()
        return projectsRequest
      }

      async function ensureSnapshot(root, force) {
        if (disposed || !root) return undefined
        const pending = snapshotRequests.get(root)
        if (pending !== undefined) return pending
        const current = state.snapshots[root]
        if (!force && current && current.phase === 'ready') return undefined
        mergeSnapshot(root, { phase: 'loading', data: current ? current.data : null, error: null })
        const request = (async () => {
          try {
            const data = await api.snapshot(root)
            if (disposed) return
            mergeSnapshot(root, {
              phase: 'ready',
              data: normalizeSnapshot(data),
              revision: data && Number.isFinite(data.revision) ? data.revision : null,
              error: null,
              updatedAt: Date.now(),
            })
          } catch (error) {
            if (disposed) return
            const latest = state.snapshots[root]
            mergeSnapshot(root, { phase: 'error', data: latest ? latest.data : null, error: errorInfo(error) })
          } finally {
            snapshotRequests.delete(root)
          }
        })()
        snapshotRequests.set(root, request)
        return request
      }

      function scheduleSnapshotRefresh(root, revision) {
        const existing = changeTimers.get(root)
        if (existing !== undefined) clearTimeout(existing)
        changeTimers.set(root, setTimeout(() => {
          changeTimers.delete(root)
          if (disposed) return
          const current = state.snapshots[root]
          if (revision !== undefined && revision !== null && current && current.revision !== null
            && Number(revision) <= Number(current.revision)) {
            return
          }
          ensureSnapshot(root, true)
          if (state.projects.phase === 'ready') ensureProjects(true)
        }, SSE_REFRESH_DEBOUNCE_MS))
      }

      function closeEventSource(root) {
        const entry = state.roots[root]
        if (entry && entry.sse && typeof entry.sse.close === 'function') {
          try {
            entry.sse.close()
          } catch (error) {
            // already closed
          }
        }
        if (entry) updateRoot(root, { sse: null, status: 'idle' })
      }

      function openEventSource(root) {
        if (disposed) return
        closeEventSource(root)
        if (typeof EventSource !== 'function') {
          updateRoot(root, { status: 'unsupported', sse: null })
          return
        }
        let source
        try {
          source = new EventSource(API_BASE + '/events' + queryString({ root }))
        } catch (error) {
          updateRoot(root, { status: 'error', sse: null })
          return
        }
        updateRoot(root, { sse: source, status: 'connecting' })
        source.addEventListener('open', () => updateRoot(root, { status: 'live' }))
        source.addEventListener('error', () => updateRoot(root, { status: 'error' }))
        const onEvent = (event) => {
          let revision
          try {
            const parsed = JSON.parse(event.data)
            revision = parsed && parsed.revision !== undefined ? Number(parsed.revision) : undefined
          } catch (error) {
            revision = undefined
          }
          scheduleSnapshotRefresh(root, revision)
        }
        source.addEventListener('change', onEvent)
        source.addEventListener('message', onEvent)
      }

      function cancelScheduledClose(root) {
        const timer = closeTimers.get(root)
        if (timer !== undefined) {
          clearTimeout(timer)
          closeTimers.delete(root)
        }
      }

      function releaseRoot(root) {
        const entry = state.roots[root]
        if (!entry) return
        const refs = Math.max(0, (entry.refs || 1) - 1)
        if (refs > 0) {
          updateRoot(root, { refs })
          return
        }
        updateRoot(root, { refs: 0 })
        cancelScheduledClose(root)
        closeTimers.set(root, setTimeout(() => {
          closeTimers.delete(root)
          if (disposed) return
          const latest = state.roots[root]
          if (latest && latest.refs > 0) return
          closeEventSource(root)
          const roots = Object.assign({}, state.roots)
          delete roots[root]
          publish({ roots })
        }, SSE_CLOSE_LINGER_MS))
      }

      function acquire(root) {
        if (disposed || !root) return function releaseNoop() {}
        ensureProjects()
        cancelScheduledClose(root)
        const entry = state.roots[root] || { refs: 0, status: 'idle' }
        const refs = (entry.refs || 0) + 1
        updateRoot(root, { refs })
        ensureSnapshot(root)
        if (refs === 1 || !entry.sse) openEventSource(root)
        let released = false
        return function release() {
          if (released) return
          released = true
          releaseRoot(root)
        }
      }

      function reconnect(root) {
        if (disposed || !root) return
        cancelScheduledClose(root)
        openEventSource(root)
      }

      /**
       * Ask the panel to reveal one slice of one project. The request is armed once and consumed
       * by the panel's effect, so a re-render (or a second visit) never replays it.
       * @param root - project root the slice belongs to.
       * @param sliceId - slice to select.
       * @returns how many focus requests this hub has ever issued.
       */
      function requestFocus(root, sliceId) {
        if (disposed || !root || !sliceId) return state.focusRequest ? state.focusRequest.id : 0
        const id = (state.focusRequest ? state.focusRequest.id : 0) + 1
        publish({ focusRequest: { id, root, sliceId } })
        selectProject(root)
        return id
      }

      /** Take the pending focus request (at most once per request id). */
      function consumeFocus(id) {
        const request = state.focusRequest
        if (!request || request.id !== id) return undefined
        publish({ focusRequest: null })
        return { root: request.root, sliceId: request.sliceId }
      }

      function selectProject(root) {
        if (disposed) return
        publish({ selectedRoot: root === undefined ? null : root })
        if (root) ensureSnapshot(root)
      }

      function dispose() {
        if (disposed) return
        disposed = true
        for (const timer of Array.from(changeTimers.values())) clearTimeout(timer)
        for (const timer of Array.from(closeTimers.values())) clearTimeout(timer)
        changeTimers.clear()
        closeTimers.clear()
        for (const root of Object.keys(state.roots)) {
          const entry = state.roots[root]
          if (entry && entry.sse && typeof entry.sse.close === 'function') {
            try {
              entry.sse.close()
            } catch (error) {
              // already closed
            }
          }
        }
        listeners.clear()
      }

      return {
        getState, subscribe,
        ensureProjects,
        ensureSnapshot,
        refreshSnapshot: (root, force) => ensureSnapshot(root, force !== false),
        refreshProjects: (force) => ensureProjects(force !== false),
        selectProject,
        requestFocus,
        consumeFocus,
        acquire,
        reconnect,
        dispose,
      }
    }

    // =============================================================================================
    // Runtime: thin, defensive wrappers over the client services the plugin declares in inject.
    // The panel/PM seats never touch ctx directly, so components stay render-only.
    // =============================================================================================
    function createRuntime(ctx) {
      const getService = (name) => {
        if (typeof ctx.get === 'function') {
          try {
            const value = ctx.get(name)
            if (value !== undefined) return value
          } catch (error) {
            // service not present in this composition
          }
        }
        return ctx[name]
      }
      const getSessions = () => getService('sessions')
      const getWorkspaces = () => getService('workspaces')

      function sessionList() {
        const sessions = getSessions()
        return sessions && sessions.list
      }
      function sessionSummary(sessionId) {
        const list = sessionList()
        const snapshot = list && typeof list.getSnapshot === 'function' ? list.getSnapshot() : undefined
        const byId = snapshot && snapshot.byId
        return byId && Object.prototype.hasOwnProperty.call(byId, sessionId) ? byId[sessionId] : undefined
      }
      function subscribeSessions(listener) {
        const list = sessionList()
        if (!list || typeof list.subscribe !== 'function') return function unsubscribeNoop() {}
        return list.subscribe(listener)
      }
      function workspaceIdForSession(sessionId) {
        const workspaces = getWorkspaces()
        const snapshot = workspaces && workspaces.list && typeof workspaces.list.getSnapshot === 'function'
          ? workspaces.list.getSnapshot()
          : undefined
        const items = snapshot && Array.isArray(snapshot.items) ? snapshot.items : []
        const owner = items.find((item) => item && Array.isArray(item.sessionIds) && item.sessionIds.includes(sessionId))
        return owner && owner.workspaceId
      }
      function currentSessionCwd() {
        const list = sessionList()
        const snapshot = list && typeof list.getSnapshot === 'function' ? list.getSnapshot() : undefined
        const byId = snapshot && snapshot.byId ? snapshot.byId : {}
        const current = Object.keys(byId)
          .map((id) => byId[id])
          .find((row) => row && row.retainedBy && row.retainedBy.mainView > 0)
        return current && typeof current.cwd === 'string' ? current.cwd : undefined
      }
      function sessionExists(sessionId) {
        const list = sessionList()
        const snapshot = list && typeof list.getSnapshot === 'function' ? list.getSnapshot() : undefined
        if (!snapshot || !snapshot.byId) return undefined
        if (snapshot.phase !== undefined && snapshot.phase !== 'ready') return undefined
        return Object.prototype.hasOwnProperty.call(snapshot.byId, sessionId)
      }
      function openSession(sessionId) {
        if (typeof sessionId !== 'string' || sessionId === '') return
        try {
          ctx.uiWorkspace.openSession(sessionId)
        } catch (error) {
          console.warn('project-workbench: openSession failed', error)
        }
      }
      function openPanel() {
        try {
          ctx.layout.selectPanel(PANEL_KEY)
        } catch (error) {
          console.warn('project-workbench: selectPanel failed', error)
        }
      }
      /**
       * Open the panel and ask it to reveal one slice. The hub carries the request; the panel
       * consumes it once, so this is safe to call from any sidebar seat.
       * @param hub - the plugin hub that owns the request slot.
       * @param root - project root the slice belongs to.
       * @param sliceId - slice to reveal.
       */
      function openSlice(hub, root, sliceId) {
        if (!hub || !root || !sliceId) {
          openPanel()
          return
        }
        openPanel()
        hub.requestFocus(root, sliceId)
      }
      function uiLang() {
        if (typeof document !== 'undefined' && document.documentElement && document.documentElement.lang) {
          return String(document.documentElement.lang)
        }
        return 'zh-CN'
      }
      function notify(message) {
        try {
          if (typeof window !== 'undefined' && window.console) console.warn('project-workbench: ' + message)
        } catch (error) {
          // ignore
        }
      }

      async function waitForNewPMSession(sessions, workspaceId) {
        const list = sessions && sessions.list
        if (!list || typeof list.getSnapshot !== 'function' || typeof ctx.uiWorkspace.startSession !== 'function') {
          throw new ApiError('PM_UNAVAILABLE', 'no client API can create a PM session')
        }
        const before = list.getSnapshot()
        const known = new Set((before && before.ids) || [])
        const ui = ctx.uiWorkspace
        return new Promise((resolve, reject) => {
          let unsubscribe = function unsubscribeNoop() {}
          const timer = setTimeout(() => {
            unsubscribe()
            reject(new ApiError('PM_TIMEOUT', 'the PM session was not created in time'))
          }, 15000)
          const check = () => {
            const snapshot = list.getSnapshot()
            const ids = (snapshot && snapshot.ids) || []
            const byId = (snapshot && snapshot.byId) || {}
            const found = ids.find((id) => !known.has(id) && byId[id] && byId[id].blank && sessionPreset(byId[id]) === PM_PRESET)
            if (found !== undefined) {
              clearTimeout(timer)
              unsubscribe()
              resolve(found)
            }
          }
          if (typeof list.subscribe === 'function') unsubscribe = list.subscribe(check)
          ui.startSession(workspaceId, { agentPreset: PM_PRESET })
          check()
        })
      }

      /**
       * Create (or reuse) the blank PM session for a project.
       * uiWorkspace.startSession is fire-and-forget; connectWorkspace is the documented API that
       * returns the new Session id, which the client needs in order to POST /pm.
       */
      async function createPMSession(workspaceId) {
        if (typeof workspaceId !== 'string' || workspaceId === '') {
          throw new ApiError('PM_WORKSPACE_MISSING', 'the project workspace id is missing')
        }
        const ui = ctx.uiWorkspace
        if (ui && typeof ui.connectWorkspace === 'function') {
          const sessionId = await ui.connectWorkspace(workspaceId, { agentPreset: PM_PRESET })
          if (typeof sessionId === 'string' && sessionId !== '') return sessionId
        }
        const sessions = getSessions()
        if (sessions && typeof sessions.create === 'function') {
          const sessionId = await sessions.create({ workspaceId, agentPreset: PM_PRESET })
          if (typeof sessionId === 'string' && sessionId !== '') return sessionId
        }
        return waitForNewPMSession(sessions, workspaceId)
      }

      /** 创建 Bot 主会话（复用工作区会话创建 API；绑定动作由后端 bind-bot-session 完成）。 */
      async function createBotSession(workspaceId) {
        if (typeof workspaceId !== 'string' || workspaceId === '') {
          throw new ApiError('BOT_WORKSPACE_MISSING', 'the project workspace id is missing')
        }
        const sessions = getSessions()
        // 真机回归：uiWorkspace.connectWorkspace 会复用当前工作区里的任意 eligible blank 会话，
        // 可能把另一个 Bot 的未发言主会话当成新会话返回（complete 回写时 CONFLICT）。
        // Bot 主会话必须由宿主 sessions.create 显式创建全新的 DSH 会话，不复用任何 UI 草稿/其他 Bot 会话。
        if (sessions && typeof sessions.create === 'function') {
          const sessionId = await sessions.create({ workspaceId, agentPreset: 'project-task' })
          if (typeof sessionId === 'string' && sessionId !== '') return sessionId
        }
        // 兼容旧客户端服务接口（没有 sessions.create 时）；返回值仍由服务端凭据回写校验，复用他人会话会被明确拒绝。
        const ui = ctx.uiWorkspace
        if (ui && typeof ui.connectWorkspace === 'function') {
          const sessionId = await ui.connectWorkspace(workspaceId, { agentPreset: 'project-task' })
          if (typeof sessionId === 'string' && sessionId !== '') return sessionId
        }
        throw new ApiError('BOT_SESSION_CREATE_FAILED', '无法创建 Bot 会话（宿主会话 API 不可用）')
      }

      // 页签记忆按项目隔离：第一次进入新项目仍落在“消息”，不会沿用另一个项目的交付技术页。
      function tabStorageKey(root) {
        return 'project-workbench.tab:' + encodeURIComponent(String(root || ''))
      }
      function lastTab(root) {
        if (!root) return ''
        try { return typeof localStorage !== 'undefined' ? (localStorage.getItem(tabStorageKey(root)) || '') : '' } catch (e) { return '' }
      }
      function rememberTab(id, root) {
        if (!root) return
        try { if (typeof localStorage !== 'undefined') localStorage.setItem(tabStorageKey(root), String(id || '')) } catch (e) { /* 无本地存储时只在本次会话内记住 */ }
      }
      return {
        getSessions, getWorkspaces,
        sessionSummary, subscribeSessions, workspaceIdForSession, currentSessionCwd, sessionExists,
        openSession, openPanel, openSlice, uiLang, notify, createPMSession, createBotSession, lastTab, rememberTab,
      }
    }

    /** 当前项目的在任 PM（任职是权威；只读兼容尚未迁移的唯一旧 PM 行）。 */
    function projectPmState(data, snapshot) {
      const value = data && typeof data === 'object' ? data : {}
      if (!Array.isArray(value.appointments) || !Array.isArray(value.bots) || !Array.isArray(value.botSessions)) {
        return { ok: false, status: 'invalid-read', reason: 'control-room-incomplete' }
      }
      const active = value.appointments.filter((item) => item && item.status === 'active' && item.role === 'PM')
      if (active.length > 1) {
        return { ok: false, status: 'conflict', reason: 'multiple-active-pm', botIds: active.map((item) => item.botId).filter(Boolean) }
      }
      let botId = ''
      let displayName = ''
      let legacy = false
      if (active.length === 1) {
        botId = String(active[0].botId || '')
        if (!botId) return { ok: false, status: 'no-pm', reason: 'empty-appointment' }
        const bot = value.bots.find((item) => item && item.id === botId)
        displayName = bot && (bot.displayName || bot.name) ? String(bot.displayName || bot.name) : '项目经理'
        if (!bot || bot.projectMember === false) return { ok: false, status: 'pm-unavailable', reason: 'pm-not-member', botId, displayName }
        if (bot.status === 'disabled') return { ok: false, status: 'pm-unavailable', reason: 'pm-disabled', botId, displayName }
      } else {
        // 有过任职但当前没有 active：不能拿旧会话回填，必须由用户重新任命 PM。
        if (value.appointments.some((item) => item && item.role === 'PM')) {
          return { ok: false, status: 'no-pm', reason: 'appointment-ended' }
        }
        const pm = snapshot && snapshot.pm
        if (pm && pm.kind === 'pm' && (pm.status === undefined || pm.status === 'active') && pm.botId && pm.dshSessionId) {
          botId = String(pm.botId)
          displayName = String(pm.name || '项目经理')
          legacy = true
        } else {
          return { ok: false, status: 'no-pm', reason: 'no-appointment' }
        }
      }
      const matches = value.botSessions.filter((item) => item && String(item.botId || '') === botId)
      if (matches.length > 1) return { ok: false, status: 'conflict', reason: 'multiple-main-sessions', botId, displayName, legacy }
      let dshSessionId = ''
      if (matches.length === 1 && typeof matches[0].dshSessionId === 'string') dshSessionId = matches[0].dshSessionId
      if (!dshSessionId && legacy && snapshot && snapshot.pm && snapshot.pm.dshSessionId) dshSessionId = String(snapshot.pm.dshSessionId)
      const hasSession = dshSessionId !== ''
      return {
        ok: true, status: 'ready', botId, displayName, legacy,
        hasSession, sessionState: hasSession ? 'bound' : 'unbound', dshSessionId,
      }
    }

    /**
     * 所有“和项目 PM 对话”入口的唯一流程：
     * 当前项目 → 当前在任 PM Bot → 该 Bot 的主会话绑定 → 打开/安全创建。
     * 旧 PM 行不会与任职竞争；读取/绑定异常时不新建，返回可解释状态交给界面提示下一步。
     */
    async function openProjectPMFlow(api, hub, runtime, options) {
      const settings = options || {}
      const { root, workspaceId } = settings
      const snapshot = normalizeSnapshot(settings.snapshot)
      if (!root || !workspaceId) {
        throw new ApiError('PM_ENTRY_ARGS', '打开 PM 对话需要当前项目和它的工作区。')
      }
      let data
      try {
        data = await api.controlRoom(root)
      } catch (error) {
        throw new ApiError('PM_STATUS_READ_FAILED', '无法读取当前 PM 与对话状态，未新建或改动任何会话。请检查连接后重试。', error && error.status,
          error ? { issues: error.issues, hints: error.hints, details: error.details, plan: error.plan } : undefined)
      }
      const state = projectPmState(data, snapshot)
      if (!state.ok) return state
      if (settings.botId && settings.botId !== state.botId) {
        return Object.assign({}, state, { status: 'changed', reason: 'pm-changed' })
      }
      try {
        const result = await openBotChatFlow(api, hub, runtime, {
          root, workspaceId, botId: state.botId,
          rebuild: settings.rebuild === true || settings.forceRebuild === true,
          forceRebuild: settings.forceRebuild === true,
          expectedDshSessionId: settings.expectedDshSessionId,
          controlData: data,
        })
        return Object.assign({}, result, { botId: state.botId, displayName: state.displayName, legacy: state.legacy === true })
      } catch (error) {
        if (error && (error.code === 'BOT_BINDING_CHANGED' || error.code === 'BOT_BINDING_MISSING')) {
          return Object.assign({}, state, { status: 'changed', reason: error.code })
        }
        throw error
      }
    }

    /**
     * I1.3：首次创建/显式重建的唯一宿主创建路径。
     * 先向服务端预留（服务端保证同一 Bot 同时只有一个创建者），再调用 DSH；
     * 创建成功后用 credential 回写真实 DSH ID。失败时释放本次预留，绝不伪造 Session ID。
     */
    async function provisionBotChatSession(api, runtime, settings) {
      const { root, workspaceId, botId, rebuildExisting, expectedDshSessionId } = settings || {}
      let reserved
      try {
        reserved = await api.control({
          root, action: 'reserve-bot-session', botId,
          ...(rebuildExisting ? { rebuildExisting: true, expectedDshSessionId } : {}),
        })
      } catch (error) {
        throw new ApiError(error && error.code ? error.code : 'BOT_SESSION_RESERVE_FAILED',
          '未能预留 Bot 主会话，未调用宿主创建：' + String(error && error.message ? error.message : error),
          error && error.status)
      }
      const reservation = reserved && reserved.reservation
      if (!reservation || (reservation.mode !== 'provisioning' && reservation.mode !== 'existing')) {
        throw new ApiError('BOT_RESERVATION_INVALID', 'Bot 主会话预留响应不完整，未调用宿主创建')
      }
      if (reservation.mode === 'existing') {
        const existingId = (reservation.session && (reservation.session.dshSessionId || reservation.session.dsh_session_id))
          || (reservation.binding && reservation.binding.dshSessionId) || ''
        if (!existingId) throw new ApiError('BOT_RESERVATION_INVALID', '已有主会话缺少 DSH ID，未调用宿主创建')
        let exists
        try { exists = runtime.sessionExists(existingId) } catch (error) { exists = undefined }
        if (exists === true) {
          runtime.openSession(existingId)
          return { status: 'opened', sessionId: existingId, created: false, reused: true, rebuilt: false, botId }
        }
        if (exists !== false) return { status: 'unknown', botId, dshSessionId: existingId, reason: 'host-status-unavailable' }
        return { status: 'rebuild-required', botId, dshSessionId: existingId, reason: 'host-session-missing' }
      }
      // 同一 Bot 已有其他请求正在创建：只允许 created=true 的预留持有者调用宿主。
      // 非创建者若也做一次“新建”，会留下第二个未绑定的 DSH 会话；这里只等待/提示重查。
      if (reservation.created !== true) {
        return {
          status: 'provisioning', botId, reason: 'reservation-in-progress',
          bindingId: (reservation.binding && reservation.binding.id) || '',
          stale: reservation.stale === true, expiresAt: reservation.expiresAt || '',
          createdAt: (reservation.binding && reservation.binding.createdAt) || '',
        }
      }
      const credential = reservation.credential || (reservation.binding && reservation.binding.credential)
      if (!credential) throw new ApiError('BOT_RESERVATION_INVALID', '主会话预留缺少创建凭据，未调用宿主创建')
      let newSessionId
      try {
        newSessionId = await runtime.createBotSession(workspaceId)
      } catch (error) {
        try { await api.control({ root, action: 'abort-bot-session', botId, credential, reason: 'host-create-failed' }) } catch (abortError) { /* 预留随后可对账释放 */ }
        throw new ApiError('BOT_SESSION_CREATE_FAILED',
          '宿主创建 Bot 会话失败，未绑定任何 DSH 会话：' + String(error && error.message ? error.message : error),
          error && error.status)
      }
      let completed
      try {
        completed = await api.control({ root, action: 'complete-bot-session', botId, credential, dshSessionId: newSessionId })
      } catch (error) {
        // 明确 4xx 说明本次回写未受理，可安全释放；网络不确定时保留预留，交给服务端对账。
        if (error && error.status >= 400 && error.status < 500) {
          try { await api.control({ root, action: 'abort-bot-session', botId, credential, reason: 'complete-rejected' }) } catch (abortError) { /* 保留原始错误 */ }
        }
        throw new ApiError(error && error.code ? error.code : 'BOT_SESSION_COMPLETE_FAILED',
          '宿主会话已创建，但绑定回写未确认：' + String(error && error.message ? error.message : error),
          error && error.status)
      }
      const actualId = completed && completed.session && (completed.session.dshSessionId || completed.session.dsh_session_id)
        ? String(completed.session.dshSessionId || completed.session.dsh_session_id) : newSessionId
      runtime.openSession(actualId)
      return { status: 'opened', sessionId: actualId, created: completed.reused !== true, reused: completed.reused === true, botId }
    }

    /**
     * P0「先查再建」：普通 Bot 主会话的唯一打开流程。
     *
     * - 读取失败与「没有绑定」分开：读取异常直接抛错，不创建、不改写；
     * - 已绑定且宿主确认存活：只打开，不调用任何创建/绑定 API；
     * - 宿主状态未知：返回 unknown 供界面提示恢复，绝不当作已失效；
     * - 宿主确认旧会话不在：返回 rebuild-required，只有显式 rebuild + 旧 ID 才建新行；
     * - 从未绑定：首次创建后绑定；已有绑定被替换时后端仍会二次校验旧 ID。
     */
    async function openBotChatFlow(api, hub, runtime, options) {
      const settings = options || {}
      const root = settings.root
      const workspaceId = settings.workspaceId
      const botId = typeof settings.botId === 'string' ? settings.botId.trim() : ''
      const rebuild = settings.rebuild === true
      const forceRebuild = settings.forceRebuild === true
      if (!root || !workspaceId || !botId) {
        throw new ApiError('BOT_CHAT_ARGS', 'openBotChat 需要 root / workspaceId / botId')
      }
      const expectedDshSessionId = typeof settings.expectedDshSessionId === 'string'
        ? settings.expectedDshSessionId.trim() : ''
      if (rebuild && !expectedDshSessionId) {
        throw new ApiError('BOT_REBUILD_ARGS', '显式重建 Bot 会话需要 expectedDshSessionId')
      }

      let data = settings.controlData && typeof settings.controlData === 'object' ? settings.controlData : null
      if (!data) {
        try {
          data = await api.controlRoom(root)
        } catch (error) {
          throw new ApiError('BOT_SESSION_READ_FAILED',
            '无法读取 Bot 会话绑定，未新建或改写任何会话：' + String(error && error.message ? error.message : error),
            error && error.status,
            error ? { issues: error.issues, hints: error.hints, details: error.details, plan: error.plan } : undefined)
        }
      }
      if (!data || !Array.isArray(data.botSessions)) {
        throw new ApiError('BOT_SESSION_READ_FAILED', 'Bot 会话绑定响应不完整，未新建或改写任何会话')
      }
      const resolved = resolveBotBinding(data.botSessions, botId)
      if (!resolved.ok) {
        if (resolved.reason === 'multiple-active') {
          throw new ApiError('BOT_SESSION_CONFLICT', 'Bot ' + botId + ' 存在多个 active 主会话绑定，需先对账；未新建会话')
        }
        throw new ApiError('BOT_SESSION_READ_FAILED', 'Bot 会话绑定响应不完整，未新建或改写任何会话')
      }

      if (resolved.state === 'invalid-binding') {
        throw new ApiError('BOT_SESSION_BINDING_INVALID', 'Bot ' + botId + ' 的主会话绑定缺少 DSH ID，未新建会话；请先修复绑定')
      }

      if (resolved.state === 'unbound') {
        if (rebuild) {
          throw new ApiError('BOT_BINDING_CHANGED', 'Bot ' + botId + ' 已没有可重建的原绑定；未新建会话')
        }
        // 首次显式打开：服务端先核验项目成员并预留唯一创建权；只有预留成功才调用宿主。
        return provisionBotChatSession(api, runtime, { root, workspaceId, botId })
      }

      const oldDshSessionId = resolved.session.dshSessionId
      if (rebuild && expectedDshSessionId !== oldDshSessionId) {
        throw new ApiError('BOT_BINDING_CHANGED', 'Bot ' + botId + ' 的主会话绑定已变化，拒绝按旧状态重建；未新建会话')
      }
      let exists
      try {
        exists = runtime.sessionExists(oldDshSessionId)
      } catch (error) {
        exists = undefined
      }
      if (exists === true && !forceRebuild) {
        runtime.openSession(oldDshSessionId)
        return { status: 'opened', sessionId: oldDshSessionId, created: false, reused: true, rebuilt: false, botId }
      }
      if (exists !== true && exists !== false) {
        return { status: 'unknown', botId, dshSessionId: oldDshSessionId, reason: 'host-status-unavailable' }
      }
      if (!rebuild && !forceRebuild) {
        return { status: 'rebuild-required', botId, dshSessionId: oldDshSessionId, reason: 'host-session-missing' }
      }

      const provisioned = await provisionBotChatSession(api, runtime, {
        root, workspaceId, botId, rebuildExisting: true, expectedDshSessionId: oldDshSessionId,
      })
      if (provisioned.status !== 'opened') return provisioned
      return Object.assign({}, provisioned, {
        rebuilt: true, created: provisioned.created === true, reused: provisioned.reused === true,
        previousDshSessionId: oldDshSessionId,
      })
    }

    // =============================================================================================
    // Shared React plumbing: observable subscription, async action state, small presentational atoms.
    // =============================================================================================
    function useHubState(hub) {
      return React.useSyncExternalStore(hub.subscribe, hub.getState, hub.getState)
    }

    /** Re-render when the DSH Session list changes (cwd / preset for the PM seats). */
    function useSessionReactive(runtime) {
      const [, force] = React.useReducer((count) => count + 1, 0)
      React.useEffect(() => runtime.subscribeSessions(force), [runtime])
      return force
    }

    /** Local busy/error/ok around one async user action. */
    function useAsyncAction() {
      const [state, setState] = React.useState({ busy: false, error: null, ok: false })
      const run = React.useCallback(async (task) => {
        setState({ busy: true, error: null, ok: false })
        try {
          const result = await task()
          setState({ busy: false, error: null, ok: true })
          return result
        } catch (error) {
          setState({ busy: false, error, ok: false })
          return undefined
        }
      }, [])
      const reset = React.useCallback(() => setState({ busy: false, error: null, ok: false }), [])
      return { busy: state.busy, error: state.error, ok: state.ok, run, reset }
    }

    /** Slot components receive the framework t seat; fall back to the plugin dictionary in tests. */
    function pickT(props) {
      if (props && typeof props.t === 'function') return props.t
      if (props && typeof props.fallbackT === 'function') return props.fallbackT
      return fallbackTranslate
    }

    /** Resolve the project a DSH Session belongs to (cwd first, workspace registry second). */
    function resolveProjectForSession(projects, summary, sessionId, runtime) {
      if (!Array.isArray(projects) || projects.length === 0) return undefined
      if (summary) {
        const byCwd = matchProjectByCwd(projects, summary.cwd)
        if (byCwd) return byCwd
      }
      const workspaceId = runtime && typeof runtime.workspaceIdForSession === 'function'
        ? runtime.workspaceIdForSession(sessionId)
        : undefined
      return matchProjectByWorkspace(projects, workspaceId)
    }

    /** Shared context for the two PM session seats (badge + composer dock). */
    function useSessionProjectContext(hub, runtime, sessionId) {
      const state = useHubState(hub)
      useSessionReactive(runtime)
      React.useEffect(() => {
        if (state.projects.phase === 'idle') hub.ensureProjects()
      }, [state.projects.phase, hub])
      const summary = runtime.sessionSummary(sessionId)
      const project = resolveProjectForSession(state.projects.items, summary, sessionId, runtime)
      const root = project && project.exists !== false ? project.root : undefined
      React.useEffect(() => {
        if (!root) return undefined
        return hub.acquire(root)
      }, [root, hub])
      const entry = root ? state.snapshots[root] : undefined
      const snapshot = entry && entry.data ? normalizeSnapshot(entry.data) : null
      const pm = snapshot ? findPMSession(snapshot) : undefined
      const isPM = (pm !== undefined && (pm.dshSessionId === sessionId || isPMSessionRow(pm, sessionId))) || sessionPreset(summary) === PM_PRESET
      return { state, summary, project, root, entry, snapshot, pm, isPM }
    }

    function Badge(props) {
      const className = props.className ? 'wb-badge ' + props.className : 'wb-badge'
      return h('span', { className, 'data-tone': props.tone || undefined, title: props.title }, props.children)
    }

    function Dot(props) {
      return h('span', { className: 'wb-dot', 'data-tone': props.tone || undefined, 'aria-hidden': 'true' })
    }

    function StatusBadge(props) {
      const t = props.t
      if (props.status === undefined || props.status === null || props.status === '') return null
      return h(Badge, { tone: toneOfStatus(props.status), title: String(props.status) }, statusLabel(props.status, t))
    }

    function KindBadge(props) {
      return h(Badge, { tone: props.tone || 'neutral' }, props.children)
    }

    function Spinner() {
      return h('span', { className: 'wb-spinner', 'aria-hidden': 'true' })
    }

    function LoadingRow(props) {
      return h('div', { className: 'wb-loading', role: 'status' }, h(Spinner), h('span', null, props.label))
    }

    function EmptyState(props) {
      return h('div', { className: 'wb-empty', role: 'status' },
        props.title ? h('p', { className: 'wb-empty-title' }, props.title) : null,
        props.detail ? h('p', { className: 'wb-muted' }, props.detail) : null,
        props.children || null,
      )
    }

    function ErrorBanner(props) {
      const t = props.t
      const info = errorInfo(props.error)
      const story = errorStory(props.error)
      const raw = [
        '错误码：' + (info.code || 'UNKNOWN') + (info.status ? ' · HTTP ' + String(info.status) : ''),
        info.message ? '原始信息：' + info.message : '',
      ].concat(info.hints.slice(0, 4).map((hint) => '提示：' + (hint && typeof hint === 'object' ? (hint.hint || JSON.stringify(hint)) : String(hint))))
        .concat(errorDetailLines(props.error)).filter(Boolean)
      return h('div', { className: 'wb-banner wb-error-banner', 'data-tone': 'error', role: 'alert', 'data-error-code': info.code || 'UNKNOWN' },
        h('div', { className: 'wb-banner-grow wb-story' },
          h('strong', { className: 'wb-story-title' }, props.title || story.title || '操作没有完成'),
          h('span', null, '发生了什么：' + story.what),
          h('span', null, '已有内容：' + story.keep),
          h('span', null, '下一步：' + story.next),
        ),
        props.onRetry ? h('button', { type: 'button', className: 'wb-btn', 'data-size': 'sm', onClick: props.onRetry }, props.retryLabel || t('panel.retry')) : null,
        h('details', { className: 'wb-error-details' },
          h('summary', null, '查看技术详情'),
          h('pre', { className: 'wb-event-raw' }, raw.join('\n'))),
      )
    }

    function Notice(props) {
      return h('p', { className: 'wb-notice', 'data-tone': props.tone || 'ok', role: props.tone === 'error' ? 'alert' : 'status' }, props.children)
    }

    function SectionCard(props) {
      return h('section', { className: 'wb-card' },
        h('div', { className: 'wb-card-head' },
          h('div', null,
            h('h3', { className: 'wb-card-title' }, props.title),
            props.subtitle ? h('p', { className: 'wb-card-sub' }, props.subtitle) : null,
          ),
          props.actions ? h('div', { className: 'wb-card-actions' }, props.actions) : null,
        ),
        props.children,
      )
    }

    function Field(props) {
      return h(Fragment, null,
        h('dt', null, props.label),
        h('dd', null, props.children === undefined || props.children === null || props.children === '' ? '—' : props.children),
      )
    }

    function CountCard(props) {
      return h('div', { className: 'wb-count' },
        h('div', { className: 'wb-count-value' }, String(props.value === undefined ? 0 : props.value)),
        h('div', { className: 'wb-count-label' }, props.label),
      )
    }

    function Chevron(props) {
      const glyph = props.open ? '\u2304' : '\u203A'
      return h('svg', {
        viewBox: '0 0 16 16', width: 12, height: 12, 'aria-hidden': 'true',
        style: { transform: props.open ? 'rotate(90deg)' : 'none', transition: 'transform .12s ease' },
      }, h('path', { d: 'M5.5 3.5 10 8l-4.5 4.5', fill: 'none', stroke: 'currentColor', strokeWidth: 1.6, strokeLinecap: 'round', strokeLinejoin: 'round' }))
    }

    function ProjectIcon(props) {
      const size = props.size || 18
      return h('svg', { viewBox: '0 0 24 24', width: size, height: size, 'aria-hidden': 'true', focusable: 'false' },
        h('path', { d: 'M4 6.5A2.5 2.5 0 0 1 6.5 4h4l2 2h5A2.5 2.5 0 0 1 20 8.5v8A2.5 2.5 0 0 1 17.5 19h-11A2.5 2.5 0 0 1 4 16.5z', fill: 'none', stroke: 'currentColor', strokeWidth: 1.7, strokeLinejoin: 'round' }),
        h('path', { d: 'M8 12h3M8 15h6', fill: 'none', stroke: 'currentColor', strokeWidth: 1.7, strokeLinecap: 'round' }),
      )
    }

    function SliceIcon(props) {
      const size = props.size || 12
      return h('svg', { viewBox: '0 0 16 16', width: size, height: size, 'aria-hidden': 'true', focusable: 'false' },
        h('path', { d: 'M2.5 4.5h11M2.5 8h11M2.5 11.5h7', fill: 'none', stroke: 'currentColor', strokeWidth: 1.5, strokeLinecap: 'round' }),
      )
    }

    function LocateIcon(props) {
      const size = props.size || 14
      return h('svg', { viewBox: '0 0 16 16', width: size, height: size, 'aria-hidden': 'true', focusable: 'false' },
        h('circle', { cx: 8, cy: 8, r: 4.6, fill: 'none', stroke: 'currentColor', strokeWidth: 1.5 }),
        h('path', { d: 'M8 1.4v2.4M8 12.2v2.4M1.4 8h2.4M12.2 8h2.4', fill: 'none', stroke: 'currentColor', strokeWidth: 1.5, strokeLinecap: 'round' }),
      )
    }

    function CopyIcon(props) {
      const size = props.size || 14
      return h('svg', { viewBox: '0 0 16 16', width: size, height: size, 'aria-hidden': 'true', focusable: 'false' },
        h('rect', { x: 5.5, y: 5.5, width: 8, height: 8, rx: 1.5, fill: 'none', stroke: 'currentColor', strokeWidth: 1.4 }),
        h('path', { d: 'M10.5 3.5a1 1 0 0 0-1-1h-6a1 1 0 0 0-1 1v6a1 1 0 0 0 1 1', fill: 'none', stroke: 'currentColor', strokeWidth: 1.4, strokeLinecap: 'round' }),
      )
    }

    /** Copy text to the clipboard; failures are silent (the menu just closes). */
    function copyText(text) {
      if (typeof text !== 'string' || text === '') return
      try {
        if (typeof navigator !== 'undefined' && navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
          void navigator.clipboard.writeText(text)
        }
      } catch (error) {
        // clipboard unavailable: nothing else to do
      }
    }

    function RefreshIcon() {
      return h('svg', { viewBox: '0 0 16 16', width: 13, height: 13, 'aria-hidden': 'true' },
        h('path', { d: 'M13 8a5 5 0 1 1-1.6-3.7M13 3v3h-3', fill: 'none', stroke: 'currentColor', strokeWidth: 1.5, strokeLinecap: 'round', strokeLinejoin: 'round' }),
      )
    }

    function BackIcon() {
      return h('svg', { viewBox: '0 0 16 16', width: 13, height: 13, 'aria-hidden': 'true' },
        h('path', { d: 'M10 3 5 8l5 5', fill: 'none', stroke: 'currentColor', strokeWidth: 1.6, strokeLinecap: 'round', strokeLinejoin: 'round' }),
      )
    }

    /** ADR-0005：交接换人（两个相反箭头，表示「换人接手」）。 */
    function SwapIcon(props) {
      const size = props && props.size ? props.size : 12
      return h('svg', { viewBox: '0 0 16 16', width: size, height: size, 'aria-hidden': 'true' },
        h('path', { d: 'M3 5.5h8M8.5 3 11 5.5 8.5 8M13 10.5H5M7.5 8 5 10.5 7.5 13', fill: 'none', stroke: 'currentColor', strokeWidth: 1.4, strokeLinecap: 'round', strokeLinejoin: 'round' }),
      )
    }

    /** Localized language tag for Intl formatting (document lang owned by the locale runtime). */
    function uiLang(runtime) {
      return runtime && typeof runtime.uiLang === 'function' ? runtime.uiLang() : 'zh-CN'
    }

    // =============================================================================================
    // Main keyed panel (key = project-workbench): project switcher, header, tree navigation, tabs.
    // =============================================================================================
    function toggleSet(set, key) {
      const next = new Set(set)
      if (next.has(key)) next.delete(key)
      else next.add(key)
      return next
    }

    function activeProjectOf(projects, selectedRoot, runtime) {
      return projects.find((project) => samePath(project.root, selectedRoot))
        || pickDefaultProject(projects, selectedRoot, runtime.currentSessionCwd())
    }

    function WorkNavigation({ t, tab, navigate, treeOpen, toggleTree, pendingCount }) {
      const area = WORK_AREAS.find((item) => item.pages.includes(tab)) || WORK_AREAS[0]
      return h('nav', { className: 'wb-navigation', 'aria-label': t('panel.title') },
        h('div', { className: 'wb-areas' },
          WORK_AREAS.map((item) => h('button', {
            key: item.label, type: 'button', className: 'wb-area',
            'aria-pressed': area === item, onClick: () => navigate(item.pages[0]),
          }, t(item.label))),
          h('button', { type: 'button', className: 'wb-tree-switch', title: t('tree.title'),
            'aria-expanded': treeOpen, 'aria-label': t('nav.tree'), onClick: toggleTree,
          }, h(ProjectIcon, { size: 16 }), h('span', null, t('nav.tree'))),
        ),
        h('div', { className: 'wb-pages', 'aria-label': t(area.label) },
          area.pages.map((id) => h('button', {
            key: id, type: 'button', className: 'wb-page', 'aria-current': id === tab ? 'page' : undefined,
            onClick: () => navigate(id),
          }, t(id === 'control' ? 'nav.units' : 'tabs.' + id),
          id === 'decisions' && pendingCount > 0 ? h('span', { className: 'wb-tab-count' }, String(pendingCount)) : null)),
        ),
      )
    }

    function WorkbenchPanel(props) {
      const t = pickT(props)
      const { hub, actions, runtime } = props
      const state = useHubState(hub)
      const [expanded, setExpanded] = React.useState(() => new Set())
      const [selected, setSelected] = React.useState(null)
      // I3：首次进入任意项目都先到消息；各项目自己的上次页签在 root 确定后再恢复。
      const [tab, setTabState] = React.useState('messages')
      const [settingsBotId, setSettingsBotId] = React.useState('')
      const rootRef = React.useRef('')
      const setTab = React.useCallback((id) => {
        const next = WORK_AREAS.some((area) => area.pages.includes(id)) ? id : (LEGACY_ROUTES[id] || 'overview')
        setTabState(next)
        try { if (runtime && typeof runtime.rememberTab === 'function') runtime.rememberTab(next, rootRef.current) } catch (e) { /* 本地记忆失败不影响导航 */ }
      }, [runtime])
      const [treeOpen, setTreeOpen] = React.useState(false)
      const [refreshToken, setRefreshToken] = React.useState(0)
      const detailScroll = React.useRef(null)
      React.useEffect(() => {
        if (detailScroll.current) detailScroll.current.scrollTop = 0
      }, [tab, selected && selected.key])
      const [docState, setDocState] = React.useState({ id: null, version: null, phase: 'idle', data: null, error: null })
      const initAction = useAsyncAction()

      const projects = state.projects.items
      const project = React.useMemo(() => activeProjectOf(projects, state.selectedRoot, runtime), [projects, state.selectedRoot, runtime])
      const defaultRoot = project ? project.root : undefined
      const root = project ? project.root : undefined
      const live = !!(project && project.exists && project.initialized)
      rootRef.current = root || ''

      // 切项目先清掉上一项目的局部选择；首次进入该项目恢复它自己的页签，或落在消息引导。
      const tabRootRef = React.useRef('')
      React.useEffect(() => {
        if (!root) { tabRootRef.current = ''; return }
        if (tabRootRef.current === root) return
        tabRootRef.current = root
        let saved = ''
        try { saved = runtime && runtime.lastTab ? runtime.lastTab(root) : '' } catch (e) { saved = '' }
        const next = WORK_AREAS.some((area) => area.pages.includes(saved)) ? saved : (LEGACY_ROUTES[saved] || 'messages')
        setTabState(next)
        setExpanded(new Set())
        setSelected(null)
        setSettingsBotId('')
        setTreeOpen(false)
        setDocState({ id: null, version: null, phase: 'idle', data: null, error: null })
      }, [root, runtime])

      React.useEffect(() => {
        hub.ensureProjects()
      }, [hub])
      React.useEffect(() => {
        if (defaultRoot && !samePath(defaultRoot, state.selectedRoot || '')) hub.selectProject(defaultRoot)
      }, [defaultRoot, state.selectedRoot, hub])
      React.useEffect(() => {
        if (!root || !live) return undefined
        return hub.acquire(root)
      }, [root, live, hub])

      const entry = root ? state.snapshots[root] : undefined
      const snapshotData = entry ? entry.data : null
      const norm = React.useMemo(() => normalizeSnapshot(snapshotData), [snapshotData])

      // 当前 PM 与主对话状态只认当前项目的 Control Room 读模型（带 root 防旧请求串项目）。
      const [projectControl, setProjectControl] = React.useState({ root: null, phase: 'idle', data: null, error: null })
      const [pmAction, setPmAction] = React.useState({ root: null, busy: false, notice: null, error: null })
      const [pmReload, setPmReload] = React.useState(0)
      const pmEntryInFlight = React.useRef(new Map())
      const activeRootRef = React.useRef(root)
      activeRootRef.current = root
      React.useEffect(() => {
        if (!root || !live) {
          setProjectControl({ root: root || null, phase: 'idle', data: null, error: null })
          setPmAction({ root: root || null, busy: false, notice: null, error: null })
          return undefined
        }
        let cancelled = false
        setProjectControl((previous) => previous.root === root
          ? { root, phase: 'loading', data: previous.data, error: null }
          : { root, phase: 'loading', data: null, error: null })
        Promise.resolve()
          .then(() => actions.loadControlRoom(root))
          .then((data) => { if (!cancelled) setProjectControl({ root, phase: 'ready', data: data || null, error: null }) })
          .catch((error) => { if (!cancelled) setProjectControl({ root, phase: 'error', data: null, error }) })
        return () => { cancelled = true }
      }, [root, live, refreshToken, pmReload, actions])

      const pmState = React.useMemo(() => {
        if (!root || !live) return { ok: false, status: 'unavailable' }
        if (projectControl.root !== root || projectControl.phase === 'idle' || projectControl.phase === 'loading') return { ok: false, status: 'loading' }
        if (projectControl.phase === 'error') return { ok: false, status: 'load-error', error: projectControl.error }
        return projectPmState(projectControl.data, norm)
      }, [root, live, projectControl, norm])

      const refreshPmContext = React.useCallback(() => {
        setPmAction({ root: root || null, busy: false, notice: null, error: null })
        setPmReload((value) => value + 1)
      }, [root])

      // 所有 PM 入口共用这个单飞流程；同一项目重复点击只发一次，后端再用唯一预留防跨窗口并发。
      const enterProjectPM = React.useCallback((options) => {
        if (!project || !live) return Promise.resolve(null)
        const targetRoot = project.root
        const workspaceId = (norm && norm.workspaceId) || project.workspaceId
        if (!workspaceId) {
          const error = new ApiError('PM_ENTRY_ARGS', '这个项目还没有可用的工作区，无法打开 PM 对话。')
          if (activeRootRef.current === targetRoot) setPmAction({ root: targetRoot, busy: false, notice: null, error })
          return Promise.resolve(null)
        }
        const inflight = pmEntryInFlight.current
        if (inflight.has(targetRoot)) return inflight.get(targetRoot)
        if (activeRootRef.current === targetRoot) setPmAction({ root: targetRoot, busy: true, notice: null, error: null })
        let settle
        const promise = new Promise((resolve) => { settle = resolve })
        inflight.set(targetRoot, promise)
        Promise.resolve()
          .then(() => actions.enterPM(Object.assign({ root: targetRoot, workspaceId, snapshot: norm }, options || {})))
          .then((result) => {
            if (activeRootRef.current === targetRoot) {
              if (result && result.status === 'opened') {
                setPmAction({ root: targetRoot, busy: false, notice: null, error: null })
                if (hub) hub.refreshSnapshot(targetRoot, true)
              } else {
                setPmAction({ root: targetRoot, busy: false, notice: result || { status: 'invalid-read' }, error: null })
              }
              setPmReload((value) => value + 1)
            }
            settle(result)
          })
          .catch((error) => {
            if (activeRootRef.current === targetRoot) {
              setPmAction({ root: targetRoot, busy: false, notice: null, error })
              setPmReload((value) => value + 1)
            }
            settle(undefined)
          })
          .finally(() => { if (inflight.get(targetRoot) === promise) inflight.delete(targetRoot) })
        return promise
      }, [project, live, norm, actions, hub])

      const pmVisibleAction = pmAction.root === root ? pmAction : { root, busy: false, notice: null, error: null }
      const pmBusy = pmVisibleAction.busy || pmState.status === 'loading'
      const onEnterPM = React.useCallback(() => enterProjectPM(), [enterProjectPM])
      const retryPmEntry = React.useCallback(() => enterProjectPM(), [enterProjectPM])
      const rebuildPmEntry = React.useCallback(() => {
        const notice = pmVisibleAction.notice
        if (!notice || notice.status !== 'rebuild-required' || !notice.dshSessionId) return Promise.resolve(null)
        return enterProjectPM({ rebuild: true, expectedDshSessionId: notice.dshSessionId, botId: notice.botId })
      }, [enterProjectPM, pmVisibleAction.notice])
      const abandonPmProvisioning = React.useCallback(async () => {
        const notice = pmVisibleAction.notice
        if (pmVisibleAction.busy || !notice || notice.status !== 'provisioning' || notice.stale !== true || !notice.bindingId) return
        if (typeof window !== 'undefined' && typeof window.confirm === 'function'
          && !window.confirm('请先确认已在 DSH 核对过：宿主没有为这次预留创建会话。\n释放后再次创建会是一个新尝试；如果宿主其实已经创建，请不要确认释放，改为联系管理员对账。')) return
        const targetRoot = root
        setPmAction({ root: targetRoot, busy: true, notice: null, error: null })
        try {
          await actions.controlAction({
            root: targetRoot, action: 'abandon-bot-provisioning', botId: notice.botId,
            expectedBindingId: notice.bindingId, confirmedNotCreated: true,
            reason: 'panel-owner-confirmed-host-not-created',
          })
          if (activeRootRef.current === targetRoot) {
            setPmAction({ root: targetRoot, busy: false, notice: null, error: null })
            setPmReload((value) => value + 1)
            if (hub) hub.refreshSnapshot(targetRoot, true)
          }
        } catch (error) {
          if (activeRootRef.current === targetRoot) setPmAction({ root: targetRoot, busy: false, notice: null, error })
        }
      }, [actions, hub, pmVisibleAction, root])
      const openPmMembers = React.useCallback(() => { setSettingsBotId(''); setTab('members') }, [setTab])
      // 快照里的 tree 只有 counts（体积考虑）；展开某个切片时按需取 /slice 明细再合并，
      // 否则「摘要说有 16 条证据、展开却是 0」这种自相矛盾会一直存在。
      const [sliceDetails, setSliceDetails] = React.useState(() => new Map())
      const pendingDetails = React.useRef(new Set())
      React.useEffect(() => {
        setSliceDetails(new Map())
        pendingDetails.current = new Set()
      }, [root])
      const tree = React.useMemo(() => mergeSliceDetails(norm.tree, sliceDetails), [norm.tree, sliceDetails])
      const treeData = React.useMemo(() => collectTreeData(tree), [tree])
      const maps = React.useMemo(() => ({
        stageBySlice: stageBySliceMap(tree),
        sliceTitles: sliceTitleMap(tree),
        sessionTitles: sessionTitleMap(norm.sessions.length > 0 ? norm.sessions : treeData.sessions),
      }), [tree, treeData, norm.sessions])
      const rows = React.useMemo(() => flattenTree(tree, expanded), [tree, expanded])

      // 需要明细的切片 = 已展开的切片 + 当前选中的切片。
      const detailWanted = React.useMemo(() => {
        const ids = []
        if (selected && selected.kind === 'slice' && selected.slice && selected.slice.id) ids.push(selected.slice.id)
        for (const key of expanded) {
          if (typeof key === 'string' && key.indexOf('slice:') === 0) ids.push(key.slice('slice:'.length))
        }
        return Array.from(new Set(ids))
      }, [expanded, selected])

      React.useEffect(() => {
        if (!root || !live) return undefined
        const loadSlice = actions && typeof actions.loadSlice === 'function' ? actions.loadSlice : null
        if (!loadSlice) return undefined
        let cancelled = false
        for (const sliceId of detailWanted) {
          if (!sliceId || sliceDetails.has(sliceId) || pendingDetails.current.has(sliceId)) continue
          pendingDetails.current.add(sliceId)
          Promise.resolve()
            .then(() => loadSlice(root, sliceId))
            .then((detail) => {
              if (cancelled || !detail) return
              setSliceDetails((previous) => {
                if (previous.has(sliceId)) return previous
                const next = new Map(previous)
                next.set(sliceId, detail)
                return next
              })
            })
            .catch(() => { /* 详情取不到就保持计数显示，不把树弄挂 */ })
            .then(() => { pendingDetails.current.delete(sliceId) })
        }
        return () => { cancelled = true }
      }, [root, live, detailWanted, sliceDetails, actions])

      React.useEffect(() => {
        if (!snapshotData || norm.tree.length === 0) return
        setExpanded((previous) => (previous.size > 0 ? previous : defaultExpandedKeys(norm.tree, norm.stages, norm.project && norm.project.stage)))
      }, [snapshotData, norm])

      // Consume one "locate this slice" request from the sidebar: reveal its stage + slice,
      // select the slice row and land on the Sessions tab. The request is taken at most once.
      const focusRequest = state.focusRequest
      React.useEffect(() => {
        if (!focusRequest || !snapshotData) return
        if (root && !samePath(root, focusRequest.root)) return
        const found = sliceSelection(norm.tree, focusRequest.sliceId)
        hub.consumeFocus(focusRequest.id)
        if (!found) return
        setExpanded((previous) => withKeys(previous, [found.stageKey, found.sliceKey]))
        setSelected(found.row)
        setTreeOpen(false)
        setTab('sessions')
      }, [focusRequest, snapshotData, root, norm.tree, hub])

      const loadDoc = React.useCallback(async (docId, version) => {
        if (!root || !docId) return
        setDocState({ id: docId, version: version === undefined ? null : version, phase: 'loading', data: null, error: null })
        try {
          const data = await actions.loadDoc(root, docId, version)
          setDocState({
            id: docId,
            version: data && data.version !== undefined ? data.version : version,
            phase: 'ready',
            data,
            error: null,
          })
        } catch (error) {
          setDocState({ id: docId, version: version === undefined ? null : version, phase: 'error', data: null, error })
        }
      }, [root, actions])

      const openDocument = React.useCallback((docId, version) => {
        setTab('documents')
        loadDoc(docId, version)
      }, [loadDoc])

      const selectRow = React.useCallback((row) => {
        if (!row) return
        if (row.kind === 'group') {
          setExpanded((previous) => toggleSet(previous, row.key))
          return
        }
        setSelected(row)
        if (row.kind === 'document') openDocument(row.node.id)
        else if (row.kind === 'decision') setTab('decisions')
        else if (row.kind === 'session') setTab('sessions')
        else setTab('overview')
      }, [openDocument])

      const toggleRow = React.useCallback((row) => {
        setExpanded((previous) => toggleSet(previous, row.key))
      }, [])

      const onInit = React.useCallback(() => {
        if (!project) return
        initAction.run(() => actions.initProject(project.root))
      }, [project, initAction.run, actions])

      const onRefresh = React.useCallback(() => {
        setRefreshToken((v) => v + 1)
        hub.refreshProjects(true)
        if (root) hub.refreshSnapshot(root, true)
      }, [hub, root])

      const pendingCount = norm.pendingDecisions.length || (project ? project.pendingDecisions || 0 : 0)
      const stageRecord = currentStage(norm.stages, norm.project && norm.project.stage)
      const headTitle = project ? projectDisplayName(project) : t('panel.title')
      const stageTitle = stageLabel(stageRecord) || (norm.project && norm.project.stage)
      const lang = uiLang(runtime)

      const pmLabel = pmState.ok
        ? pmState.displayName
        : pmState.status === 'loading' ? '正在确认…'
          : pmState.status === 'load-error' ? '暂时无法确认'
            : pmState.status === 'conflict' ? '需要核对'
              : pmState.status === 'pm-unavailable' ? (pmState.displayName || '当前不可用')
                : '尚未任命'
      const pmEntryLabel = pmState.ok
        ? (pmBusy ? (pmState.hasSession ? '正在打开 PM 对话…' : '正在准备 PM 对话…') : (pmState.hasSession ? '继续和项目 PM 对话' : '开始和项目 PM 对话'))
        : pmState.status === 'loading' ? '正在确认当前 PM…'
          : pmState.status === 'load-error' ? '重试确认当前 PM'
            : '查看项目成员'
      const headerEntry = live
        ? h('button', {
            type: 'button', className: 'wb-btn', 'data-variant': pmState.ok || pmState.status === 'load-error' ? 'primary' : undefined,
            'data-pm-entry': pmState.ok ? 'header' : 'resolve',
            'data-pm-session-state': pmState.ok ? pmState.sessionState : pmState.status,
            onClick: pmState.ok ? onEnterPM : pmState.status === 'load-error' ? refreshPmContext : pmState.status === 'loading' ? undefined : openPmMembers,
            disabled: pmBusy || pmState.status === 'loading',
            title: pmState.ok ? pmEntryLabel : '处理当前项目的 PM 任职',
          }, pmBusy ? h(Spinner) : null, pmEntryLabel)
        : project
          ? h('button', {
              type: 'button', className: 'wb-btn', 'data-variant': 'primary',
              onClick: onInit, disabled: initAction.busy,
            }, initAction.busy ? h(Spinner) : null, t(initAction.busy ? 'panel.init.busy' : 'panel.init.action'))
          : null

      const header = h('header', { className: 'wb-header' },
        h('div', { className: 'wb-title-block' },
          h('h1', { className: 'wb-title' }, headTitle || t('panel.title')),
          h('p', {
            className: 'wb-subtitle wb-project-context',
            'data-current-project': project ? project.root : '',
            'data-pm-id': pmState.ok ? pmState.botId : '',
            'data-pm-state': pmState.ok ? 'ready' : pmState.status,
          }, '当前项目：' + (headTitle || '未选择') + ' · 当前 PM：' + pmLabel),
        ),
        h('div', { className: 'wb-controls' },
          projects.length > 1
            ? h('label', { className: 'wb-filter' },
                h('span', { className: 'wb-sr-only' }, t('panel.switchProject')),
                h('select', {
                  className: 'wb-select',
                  value: state.selectedRoot || defaultRoot || '',
                  'aria-label': t('panel.switchProject'),
                  onChange: (event) => {
                    setSelected(null)
                    setTreeOpen(false)
                    setDocState({ id: null, version: null, phase: 'idle', data: null, error: null })
                    hub.selectProject(event.target.value)
                  },
                }, projectChoices(projects).map((item) => h('option', { key: item.root, value: item.root },
                  projectDisplayName(item) + (item.initialized ? '' : ' · ' + t('panel.notInitialized')),
                ))),
              )
            : null,
          stageTitle
            ? h(Badge, { tone: 'busy', title: t('panel.header.stage') }, stageTitle)
            : null,
          project && norm.project
            ? h(Badge, { tone: toneOfStatus((norm.project.health && typeof norm.project.health === 'object') ? norm.project.health.status : norm.project.health) },
                t('panel.header.health') + ': ' + healthLabel(norm.project.health, t))
            : null,
          entry && entry.phase === 'loading' ? h(Spinner) : null,
          h('button', { type: 'button', className: 'wb-icb', onClick: onRefresh, title: t('panel.refresh'), 'aria-label': t('panel.refresh') }, h(RefreshIcon)),
          headerEntry,
        ),
      )

      const body = (() => {
        if (state.projects.phase === 'loading' && projects.length === 0) {
          return h(LoadingRow, { label: t('panel.loading') })
        }
        if (state.projects.phase === 'error' && projects.length === 0) {
          return h('div', { className: 'wb-stack', style: { padding: '24px 20px' } },
            h(ErrorBanner, { t, error: state.projects.error, title: t('panel.errorProjects'), onRetry: () => hub.refreshProjects(true) }))
        }
        if (projects.length === 0) {
          return h(EmptyState, { title: t('panel.emptyProjects') })
        }
        if (!project) return h(LoadingRow, { label: t('panel.loading') })
        if (!project.exists) {
          return h('div', { className: 'wb-init' },
            h('div', { className: 'wb-init-icon' }, h(ProjectIcon, { size: 22 })),
            h('h2', null, projectDisplayName(project)),
            h('p', null, t('panel.workspaceMissing')),
          )
        }
        if (!project.initialized) {
          return h('div', { className: 'wb-init' },
            h('div', { className: 'wb-init-icon' }, h(ProjectIcon, { size: 22 })),
            h('h2', null, t('panel.init.title')),
            h('p', null, t('panel.init.description')),
            h('div', { className: 'wb-controls' },
              h('button', {
                type: 'button', className: 'wb-btn', 'data-variant': 'primary',
                onClick: onInit, disabled: initAction.busy,
              }, initAction.busy ? h(Spinner) : null, t(initAction.busy ? 'panel.init.busy' : 'panel.init.action')),
            ),
            initAction.error ? h(ErrorBanner, { t, error: initAction.error, title: t('panel.init.error') }) : null,
            initAction.ok ? h(Notice, { tone: 'ok' }, t('panel.init.success')) : null,
          )
        }
        const loadingFirst = entry && entry.phase === 'loading' && !entry.data
        const failedFirst = entry && entry.phase === 'error' && !entry.data
        if (loadingFirst) return h(LoadingRow, { label: t('panel.loadingSnapshot') })
        if (failedFirst) {
          return h('div', { className: 'wb-stack', style: { padding: '24px 20px' } },
            h(ErrorBanner, { t, error: entry.error, title: t('panel.errorSnapshot'), onRetry: () => hub.refreshSnapshot(root, true) }))
        }
        const connection = state.roots[root]
        const disconnected = connection && (connection.status === 'error' || connection.status === 'unsupported')
        const staleError = entry && entry.error && entry.data
        const degradedBanner = disconnected || staleError || norm.degraded
          ? h('div', { className: 'wb-banner', 'data-tone': 'warn' },
              h('span', { className: 'wb-banner-grow' }, t('panel.header.degraded')),
              h('button', {
                type: 'button', className: 'wb-btn', 'data-size': 'sm',
                onClick: () => {
                  hub.refreshSnapshot(root, true)
                  hub.reconnect(root)
                },
              }, t('panel.header.reconnect')))
          : null
        const activeTab = (() => {
          if (tab === 'messages') {
            return h(MessagesTab, {
              key: root, t, actions, hub, root, lang, refreshToken, pmReload, project, norm,
              workspaceId: (norm && norm.workspaceId) || (project && project.workspaceId),
              onEnterPM, pmBusy,
              onOpenSettings: (botId) => { setSettingsBotId(botId); setTab('team') },
              onNavigate: (id) => setTab(id),
            })
          }
          if (tab === 'board') {
            return h(BoardTab, { t, runtime, norm, treeData, maps, selected, onSelectRow: selectRow, project, root, lang })
          }
          if (tab === 'sessions') {
            return h(SessionsTab, {
              t, runtime, norm, treeData, maps, selected, onOpenDocument: openDocument, project, root, lang,
              onEnterPM, pmBusy, currentPmDshSessionId: pmState.ok ? pmState.dshSessionId : '',
            })
          }
          if (tab === 'documents') {
            return h(DocumentsTab, {
              t, norm, treeData, maps, selected, docState, loadDoc, lang,
              onBackToList: () => setDocState({ id: null, version: null, phase: 'idle', data: null, error: null }),
            })
          }
          if (tab === 'decisions') {
            return h(DecisionsTab, { t, actions, hub, runtime, norm, treeData, maps, selected, root, project, lang })
          }
          if (tab === 'timeline') {
            return h(TimelineTab, { t, actions, hub, norm, treeData, maps, root, selected, lang })
          }
          if (tab === 'botmemory') {
            return h(BotMemoryTab, { key: root, t, actions, hub, root, lang })
          }
          if (['control', 'dispatch', 'review', 'team', 'channels', 'schedule', 'members'].includes(tab)) {
            return h(ControlTab, {
              key: root, page: tab, refreshToken, t, actions, hub, root, lang,
              focusBotId: tab === 'team' ? settingsBotId : '',
              onNavigate: (id) => setTab(id),
              onEnterPM, pmBusy, onPmChanged: refreshPmContext,
              workspaceId: (norm && norm.workspaceId) || (project && project.workspaceId),
            })
          }
          return h(OverviewTab, {
            refreshToken,
            t, actions, hub, runtime, norm, treeData, maps, rows, selected, setSelected, setTab, project, root, lang,
            onEnterPM, enterBusy: pmBusy,
            currentPmDshSessionId: pmState.ok ? pmState.dshSessionId : '',
            onOpenDocument: openDocument, onSelectRow: selectRow, pendingCount,
          })
        })()
        const pmFeedback = pmVisibleAction.error
          ? h(ErrorBanner, { t, error: pmVisibleAction.error, title: 'PM 对话没有打开', onRetry: retryPmEntry })
          : pmVisibleAction.notice
            ? h(PmEntryNotice, {
                notice: pmVisibleAction.notice, loading: pmVisibleAction.busy,
                onRetry: retryPmEntry, onRebuild: rebuildPmEntry, onAbandon: abandonPmProvisioning, onOpenMembers: openPmMembers,
              })
            : null
        return h(Fragment, null,
          degradedBanner,
          pmFeedback ? h('div', { className: 'wb-pm-entry-feedback' }, pmFeedback) : null,
          h(WorkNavigation, { t, tab, pendingCount, treeOpen,
            toggleTree: () => setTreeOpen((open) => !open),
            navigate: (id) => { setTreeOpen(false); if (id === 'overview') setSelected(null); setTab(id) },
          }),
          h('div', { className: 'wb-cockpit' },
            treeOpen ? h('aside', { className: 'wb-tree-pane' },
              h('div', { className: 'wb-tree-head' },
                h('span', { className: 'wb-tree-title' }, t('tree.title')),
                norm.truncated ? h('span', { className: 'wb-muted', title: t('tree.truncated') }, '…') : null,
              ),
              h('div', { className: 'wb-tree-scroll', role: 'tree', 'aria-label': t('tree.label') },
                rows.length === 0
                  ? h(EmptyState, { title: t('tree.empty') })
                  : rows.map((row) => h(TreeRow, {
                      key: row.key, row, t, selected, lang,
                      onSelect: (item) => { selectRow(item); if (item.kind !== 'group') setTreeOpen(false) }, onToggle: toggleRow,
                    })),
              ),
            ) : null,
            h('section', { className: 'wb-detail' },
              h('div', { className: 'wb-detail-scroll', ref: detailScroll, key: root, 'data-page': tab }, activeTab),
            ),
          ),
        )
      })()

      return h('div', { className: 'wb-root' }, header, body)
    }

    /**
     * 渠道速率行（2026-12-10）：把 snapshot.channelUsage 翻成「哪条上游 · 几个会话 · 多快 · 是否接近上限」。
     *
     * 为什么按渠道：限速由上游按渠道/账号计算，三个会话共用一份 workbuddy 额度。
     * 逐个看会话看不出「这条渠道快撞顶了」——而这正是用户唯一关心的事。
     *
     * @param {{channels?:Array<object>, totals?:object}|null} channelUsage
     * @param {(key:string, params?:object) => string} t
     * @param {{limit?:number}} [options]
     */
    /**
     * 紧凑数字（2026-12-10）：上限是 5,000,000 这种量级时，原样打印会把 dock 撑爆。
     * 口径：<1000 原样；<1e6 用 k；否则用 M，最多一位小数（8.4k / 5M）。
     * 只用于**展示**，判定仍用原始数值 —— 别在比较里用格式化后的串。
     */
    function formatCount(value) {
      const n = Number(value)
      if (!Number.isFinite(n) || n < 0) return '0'
      if (n < 1000) return String(Math.round(n))
      if (n < 1000000) {
        const k = n / 1000
        return (k >= 100 ? String(Math.round(k)) : String(Math.round(k * 10) / 10)) + 'k'
      }
      const m = n / 1000000
      return (m >= 100 ? String(Math.round(m)) : String(Math.round(m * 10) / 10)) + 'M'
    }

    function channelUsageRows(channelUsage, t, options) {
      const source = channelUsage && typeof channelUsage === 'object' ? channelUsage : null
      const list = source && Array.isArray(source.channels) ? source.channels.filter((row) => row && typeof row === 'object') : []
      const limit = options && Number.isFinite(options.limit) ? Number(options.limit) : 4
      const rows = list.map((row) => {
        const rpm = Number(row.rpm) || 0
        const tpm = Number(row.tpm) || 0
        const sessions = Number(row.sessions) || 0
        const limitRpm = row.limit && Number.isFinite(Number(row.limit.rpm)) ? Number(row.limit.rpm) : null
        const limitTpm = row.limit && Number.isFinite(Number(row.limit.tpm)) ? Number(row.limit.tpm) : null
        // 只有真的超了才报警。接近（>80%）用 warning 色，但不改文案 —— 文案喊「超限」而数字没超会很吵。
        const over = limitRpm !== null && rpm > limitRpm
        const near = !over && limitRpm !== null && rpm >= limitRpm * 0.8
        return {
          key: String(row.id || row.code || 'channel'),
          code: String(row.code || row.id || '?'),
          label: String(row.label || row.code || row.id || '?'),
          sessions: sessions,
          rpm: rpm,
          tpm: tpm,
          models: Array.isArray(row.models) ? row.models.map(String) : [],
          limitRpm: limitRpm,
          limitTpm: limitTpm,
          tone: over ? 'error' : near ? 'warn' : 'neutral',
          label0: t('composer.channel', { code: String(row.code || row.id || '?'), sessions: String(sessions), rpm: String(rpm), tpm: String(tpm) }),
          // 短标签用紧凑数字（5M 而不是 5000000）；title 里保留精确值。
          short: t('composer.channelShort', { code: String(row.code || row.id || '?'), sessions: String(sessions), rpm: formatCount(rpm), tpm: formatCount(tpm) }),
          rpmLabel: formatCount(rpm),
          tpmLabel: formatCount(tpm),
          limitLabel: limitRpm === null && limitTpm === null
            ? ''
            : t('composer.channelLimit', {
                rpm: limitRpm === null ? '-' : formatCount(limitRpm),
                tpm: limitTpm === null ? '-' : formatCount(limitTpm),
              }),
        }
      })
      return {
        count: rows.length,
        shown: rows.slice(0, limit),
        hidden: Math.max(0, rows.length - limit),
        totals: source && source.totals ? source.totals : { sessions: 0, rpm: 0, tpm: 0 },
        rows: rows,
      }
    }

    /**
     * 会话速率行（2026-12-10）：把 /snapshot 的 sessionUsage 翻成「谁 · 什么模型 · 多快」。
     *
     * 口径写在选择器里而不是组件里，是为了可测：面板只负责画，判定（缺模型、无样本、
     * 数字怎么缩写）都在这里，纯函数无副作用。
     *
     * @param {Array<object>} usageRows snapshot.sessionUsage
     * @param {(key:string, params?:object) => string} t
     * @param {{limit?:number}} [options]
     * @returns {{count:number, totalRpm:number, totalTpm:number, rows:Array<object>}}
     */
    function sessionUsageRows(usageRows, t, options) {
      const list = Array.isArray(usageRows) ? usageRows.filter((row) => row && typeof row === 'object') : []
      const limit = options && Number.isFinite(options.limit) ? Number(options.limit) : 3
      let totalRpm = 0
      let totalTpm = 0
      const rows = list.map((row) => {
        const rpm = Number(row.rpm) || 0
        const tpm = Number(row.tpm) || 0
        totalRpm += rpm
        totalTpm += tpm
        return {
          key: String(row.sessionId || row.dshSessionId || row.name || 'session'),
          name: String(row.name || row.role || row.kind || '会话'),
          role: row.role ? String(row.role) : '',
          provider: row.provider ? String(row.provider) : '',
          model: row.model ? String(row.model) : '',
          // 没有模型记录时如实说「未记录模型」，不要拼出一个假的 provider/model 串。
          modelLabel: row.model ? [row.provider, row.model].filter(Boolean).join('/') : t('composer.modelUnknown'),
          rpm: rpm,
          tpm: tpm,
          rateLabel: t('composer.rate', { rpm: String(rpm), tpm: String(tpm) }),
          liveness: row.liveness || null,
        }
      })
      return { count: rows.length, totalRpm: totalRpm, totalTpm: totalTpm, rows: rows, shown: rows.slice(0, limit) }
    }

    /**
     * 会话存活标签（2026-12-09）。
     *
     * 后端 /snapshot 早就给了 liveness 与 lastSeenAt，但面板一次都没渲染过 ——
     * 于是「哪个队友快僵了」只有 PM 在工具里看得到，人盯着界面看不出来。
     *
     * 四档与 host/store.sessionLiveness 完全一致（alive / stale / unobserved / ended），
     * 这里不重算阈值，只把 state 翻成人话。
     * @returns {{state:string, tone:string, label:string, minutes:number|null}}
     */
    function livenessOfSession(session, t, now) {
      const source = session || {}
      const state = typeof source.liveness === 'string' && source.liveness !== ''
        ? source.liveness
        : (source.status === 'active' ? 'unobserved' : 'ended')
      const stamp = source.lastSeenAt ? Date.parse(source.lastSeenAt) : NaN
      const minutes = Number.isFinite(stamp) ? Math.max(0, Math.round(((Number.isFinite(now) ? now : Date.now()) - stamp) / 60000)) : null
      if (state === 'alive') return { state, tone: 'success', label: t('sessions.liveness.alive'), minutes }
      if (state === 'stale') return { state, tone: 'error', label: t('sessions.liveness.stale', { minutes: String(minutes === null ? '?' : minutes) }), minutes }
      if (state === 'unobserved') return { state, tone: 'warn', label: t('sessions.liveness.unobserved'), minutes }
      return { state: 'ended', tone: 'neutral', label: t('sessions.liveness.ended'), minutes }
    }

    /**
     * 切片行的关联对象计数摘要。
     *
     * 旧实现是 "T3 · S1 · D2" 这种单字母前缀，界面上没有任何图例 —— 用户看到的
     * "S3 · D1 · E16" 无法解读（S 是会话还是切片？E 是证据还是事件？）。
     * 改成带词条的 "3 任务 · 1 文档 · 16 证据"：不为零的才显示，全零返回空串；
     * 完整口径（含 0 项）走 title，鼠标悬停能看到。
     */
    function countsSummary(counts, t) {
      const source = counts || {}
      const label = (key) => (typeof t === 'function' ? t(key) : key)
      const parts = []
      if (source.tasks) parts.push(String(source.tasks) + ' ' + label('tree.section.tasks'))
      if (source.sessions) parts.push(String(source.sessions) + ' ' + label('tree.section.sessions'))
      if (source.documents) parts.push(String(source.documents) + ' ' + label('tree.section.documents'))
      if (source.decisions) parts.push(String(source.decisions) + ' ' + label('tree.section.decisions'))
      if (source.evidence) parts.push(String(source.evidence) + ' ' + label('tree.section.evidence'))
      return parts.join(' · ')
    }

    function countsSummaryTitle(counts, t) {
      const source = counts || {}
      return t('tree.count.summary.all', {
        tasks: String(source.tasks || 0),
        sessions: String(source.sessions || 0),
        documents: String(source.documents || 0),
        decisions: String(source.decisions || 0),
        evidence: String(source.evidence || 0),
      })
    }

    function TreeRow(props) {
      const { t, row, selected, lang } = props
      const isSelected = !!selected && selected.key === row.key
      const indent = { paddingLeft: String(4 + row.depth * 14) + 'px' }
      const chevron = row.expandable
        ? h('button', {
            type: 'button', className: 'wb-tree-chevron',
            'aria-label': row.expanded ? t('tree.collapse') : t('tree.expand'),
            'aria-expanded': row.expanded,
            onClick: (event) => {
              event.stopPropagation()
              props.onToggle(row)
            },
          }, h(Chevron, { open: row.expanded }))
        : h('span', { className: 'wb-tree-chevron', 'aria-hidden': 'true' })
      const labelStyle = {
        flex: 1, minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap',
        border: 0, background: 'transparent', color: 'inherit', font: 'inherit', padding: 0,
        textAlign: 'left', cursor: 'pointer',
      }
      let label = ''
      let meta = null
      if (row.kind === 'stage') {
        label = stageLabel(row.stage)
        meta = h('span', { className: 'wb-tree-meta' },
          row.stage.gate ? h(Badge, null, t('tree.stageGate', { gate: row.stage.gate })) : null,
          h(StatusBadge, { t, status: row.stage.status }),
          // 阶段行上的裸数字（如 172）同样没人看得懂：明确写成「172 切片」。
          h('span', { className: 'wb-tree-count' }, t('tree.count.slices', { count: String(row.count) })),
        )
      } else if (row.kind === 'slice') {
        label = row.slice.title || row.slice.key || row.slice.id
        meta = h('span', { className: 'wb-tree-meta' },
          row.slice.ownerRole ? h(Badge, null, row.slice.ownerRole) : null,
          h(StatusBadge, { t, status: row.slice.status }),
          countsSummary(row.counts, t) ? h('span', { className: 'wb-tree-count', title: countsSummaryTitle(row.counts, t) }, countsSummary(row.counts, t)) : null,
        )
      } else if (row.kind === 'group') {
        const group = TREE_GROUPS.find((item) => item.key === row.group)
        label = t(group ? group.label : row.group)
        meta = h('span', { className: 'wb-tree-meta' },
          h('span', { className: 'wb-tree-count' }, String(row.count)),
          // 有数量但明细还没到：如实说「加载中」，不要让人以为真的是空的。
          row.pendingDetail ? h('span', { className: 'wb-tree-count wb-muted', title: t('tree.count.detail') }, t('tree.count.detail')) : null,
        )
      } else if (row.kind === 'task') {
        label = row.node.title || row.node.id
        meta = h('span', { className: 'wb-tree-meta' },
          h(StatusBadge, { t, status: row.node.status }),
        )
      } else if (row.kind === 'session') {
        label = row.node.name || row.node.id
        meta = h('span', { className: 'wb-tree-meta' },
          row.node.role ? h(Badge, null, row.node.role) : null,
          h(StatusBadge, { t, status: row.node.status }),
        )
      } else if (row.kind === 'document') {
        label = row.node.title || row.node.logicalKey || row.node.id
        meta = h('span', { className: 'wb-tree-meta' },
          docTypeKey(row.node.type) ? h(Badge, null, docTypeLabel(row.node.type, t)) : null,
          row.node.currentVersion ? h(Badge, { tone: 'success' }, 'v' + String(row.node.currentVersion)) : null,
          h(StatusBadge, { t, status: row.node.status }),
        )
      } else if (row.kind === 'decision') {
        label = row.node.title || row.node.question || row.node.id
        meta = h('span', { className: 'wb-tree-meta' },
          row.node.irreversible ? h(Badge, { tone: 'warn' }, t('decisions.irreversible')) : null,
          h(StatusBadge, { t, status: row.node.status }),
        )
      } else if (row.kind === 'evidence') {
        label = truncate(row.node.resultSummary || row.node.uri || row.node.id, 48)
        meta = h('span', { className: 'wb-tree-meta' },
          row.node.kind ? h(Badge, null, String(row.node.kind)) : null,
        )
      }

      const kindLabel = label

      return h('div', {
        className: 'wb-tree-row',
        'data-kind': row.kind,
        'data-selected': isSelected ? 'true' : 'false',
        role: 'treeitem',
        'aria-level': row.depth + 1,
        'aria-expanded': row.expandable ? row.expanded : undefined,
        style: indent,
        title: kindLabel,
      }, chevron, h('button', {
        type: 'button', className: 'wb-tree-label', style: labelStyle,
        onClick: () => props.onSelect(row),
      }, label), meta)
    }

    /** One timeline row: time, kind, actor, slice, target and an expandable raw payload. */
    function EventRowItem(props) {
      const { t, event, maps, lang } = props
      if (!event) return null
      const slices = (maps && maps.sliceTitles) || new Map()
      const sliceTitle = event.sliceId && slices.has(event.sliceId) ? slices.get(event.sliceId) : ''
      const detail = eventDetail(event)
      if (props.compact) {
        const text = detail || sliceTitle || eventLabel(event.kind, t)
        return h('li', { className: 'wb-event' },
          h('time', { className: 'wb-event-time', dateTime: event.at || undefined }, formatTime(event.at, lang)),
          h('span', { className: 'wb-recent', title: text }, text))
      }
      return h('li', { className: 'wb-event' },
        h('time', { className: 'wb-event-time', dateTime: event.at || undefined }, formatTime(event.at, lang)),
        h('div', { className: 'wb-event-body' },
          h('div', { className: 'wb-event-main' },
            h('span', { className: 'wb-mono wb-muted' }, '#' + String(event.seq === undefined ? '?' : event.seq)),
            h(Badge, { tone: 'neutral' }, eventLabel(event.kind, t)),
            sliceTitle ? h(Badge, null, sliceTitle) : null,
            eventActor(event, maps) ? h('span', { className: 'wb-secondary' }, eventActor(event, maps)) : null,
          ),
          detail ? h('span', { className: 'wb-event-detail' }, detail) : null,
          props.raw === false
            ? null
            : h('details', null,
                h('summary', { className: 'wb-event-detail' }, t('timeline.raw')),
                h('pre', { className: 'wb-event-raw' }, JSON.stringify(event.payload === undefined ? {} : event.payload, null, 2)),
              ),
        ),
      )
    }

    /** Stage rows with gate and slice progress; a row click selects that stage in the overview. */
    function StageList(props) {
      const { t, norm, treeData, onSelectRow } = props
      const stages = norm.stages.length > 0 ? norm.stages : treeData.stages
      const progress = stageProgress(norm.tree)
      if (stages.length === 0) return h(EmptyState, { title: t('tree.empty') })
      return h('div', null, stages.map((stage) => {
        const key = stage.key || stage.id
        const p = progress.get(key) || { total: 0, active: 0 }
        return h('div', { key: key, className: 'wb-stage-row' },
          h('span', { className: 'wb-stage-key' }, key || '—'),
          h('span', { className: 'wb-stage-name' }, stage.name || ''),
          stage.gate ? h(Badge, null, t('tree.stageGate', { gate: stage.gate })) : null,
          p.total > 0 ? h('span', { className: 'wb-muted' }, String(p.active) + '/' + String(p.total)) : null,
          h(StatusBadge, { t, status: stage.status }),
          onSelectRow
            ? h('button', {
                type: 'button', className: 'wb-btn', 'data-size': 'sm', 'data-variant': 'ghost',
                onClick: () => onSelectRow({ key: 'stage:' + (stage.id || key), kind: 'stage', node: stage, stage, slice: null }),
              }, t('node.detail'))
            : null,
        )
      }))
    }

    /** Project overview + selected-node detail. */
    /**
     * ADR-0007：项目指令卡片（面板里由**用户**直接维护）。
     *
     * 为什么面板必须有：用户的原话是「那我口头的东西怎么维护」——
     * 他在对话里顺口说一句，PM 不一定记得记；而「无人值守有限」「优先 workbuddy」
     * 这类约定丢了就得重说一遍。所以给一条不依赖模型的路。
     */
    function NotesCard(props) {
      const { t, norm, root, actions } = props
      const notes = Array.isArray(norm.notes) ? norm.notes : []
      const active = notes.filter((note) => note && note.status === 'active')
      const archived = notes.filter((note) => note && note.status !== 'active')
      const [draft, setDraft] = React.useState('')
      const [kind, setKind] = React.useState('directive')
      const [busy, setBusy] = React.useState(false)
      const [error, setError] = React.useState(null)
      // ADR-0005 §2.7：阶段一发出「请 PM 写交接」后，等 snapshot.handover.version 变大再进阶段二。
      const save = async function (payload) {
        if (busy || !actions || typeof actions.saveNote !== 'function') return
        setBusy(true)
        setError(null)
        try {
          await actions.saveNote(Object.assign({ root: root }, payload))
        } catch (err) {
          setError(String(err && err.message ? err.message : err))
        } finally {
          setBusy(false)
        }
      }
      const submit = function () {
        const text = String(draft || '').trim()
        if (!text) return
        save({ action: 'add', text: text, kind: kind }).then(function () { setDraft('') }).catch(function () {})
      }
      const kinds = [
        { id: 'veto', label: t('notes.kind.veto') },
        { id: 'directive', label: t('notes.kind.directive') },
        { id: 'preference', label: t('notes.kind.preference') },
        { id: 'todo', label: t('notes.kind.todo') },
      ]
      return h(SectionCard, {
        title: t('notes.title'),
        subtitle: active.length > 0 ? t('notes.subtitle', { count: String(active.length) }) : t('notes.subtitleEmpty'),
      },
        h('div', { className: 'wb-note-form' },
          h('select', {
            className: 'wb-note-kind', value: kind, disabled: busy,
            onChange: (event) => setKind(event.target.value), 'aria-label': t('notes.kindLabel'),
          }, kinds.map((item) => h('option', { key: item.id, value: item.id }, item.label))),
          h('input', {
            className: 'wb-note-input', type: 'text', value: draft, disabled: busy,
            maxLength: 240,
            placeholder: t('notes.placeholder'),
            onChange: (event) => setDraft(event.target.value),
            onKeyDown: (event) => { if (event.key === 'Enter') { event.preventDefault(); submit() } },
          }),
          h('button', {
            type: 'button', className: 'wb-btn', 'data-size': 'sm', 'data-variant': 'primary',
            disabled: busy || String(draft || '').trim() === '', onClick: submit,
          }, busy ? t('notes.saving') : t('notes.add')),
        ),
        error ? h('p', { className: 'wb-note-error' }, error) : null,
        active.length === 0
          ? h('p', { className: 'wb-muted' }, t('notes.empty'))
          : h('ul', { className: 'wb-note-list' }, active.map((note) => h('li', { key: note.id, className: 'wb-note-row' },
              h('span', { className: 'wb-note-badge', 'data-kind': note.kind }, t('notes.kind.' + note.kind)),
              h('span', { className: 'wb-note-text', title: note.text }, note.text),
              h('button', {
                type: 'button', className: 'wb-btn', 'data-size': 'sm', disabled: busy,
                title: t('notes.closeTitle'),
                onClick: () => save({ action: 'close', id: note.id, status: 'done' }),
              }, t('notes.close')),
            ))),
        archived.length > 0
          ? h('p', { className: 'wb-muted' }, t('notes.archivedHint', { count: String(archived.length) }))
          : null,
        h('p', { className: 'wb-muted wb-note-foot' }, t('notes.foot')),
      )
    }

    // Project decisions and delivery decisions use separate actions. Keep their destinations explicit.
    function AttentionInbox({ t, root, actions, refreshToken, norm, pendingCount, progress, setTab }) {
      const canLoad = !!(root && actions && typeof actions.loadControlRoom === 'function')
      const [inbox, setInbox] = React.useState(null)
      const [retry, setRetry] = React.useState(0)
      React.useEffect(() => {
        if (!canLoad) return
        let current = true
        setInbox(null)
        const read = async () => {
          try {
            const result = await actions.loadControlRoom(root)
            if (!current) return
            const view = result && result.view
            setInbox(view && Array.isArray(view.decisionQueue) && Array.isArray(view.anomalies)
              ? { queue: view.decisionQueue, issues: view.anomalies } : { failed: true })
          } catch { if (current) setInbox({ failed: true }) }
        }
        read()
        return () => { current = false }
      }, [root, actions, canLoad, refreshToken, retry])

      const rows = []
      const add = (label, count, page, preview) => {
        if (!count) return
        rows.push(h('li', { key: label },
          h('button', { className: 'wb-linkrow', type: 'button', onClick: () => setTab(page) },
            h(Badge, { tone: 'warn' }, String(count)),
            h('span', { className: 'wb-list-main' },
              h('span', { className: 'wb-list-title' }, t(label)),
              preview ? h('span', { className: 'wb-list-sub', title: preview }, preview) : null),
            h('span', { className: 'wb-secondary' }, t('tabs.' + page)), h(Chevron, { open: false }))))
      }
      const first = norm.pendingDecisions[0]
      add('overview.pendingInbox', pendingCount || norm.pendingDecisions.length, 'decisions', first && (first.title || first.question))
      if (inbox && !inbox.failed) {
        const question = inbox.queue[0]
        const issue = inbox.issues[0]
        add('nav.queue', inbox.queue.length, 'review', question && question.question)
        add('nav.issues', inbox.issues.length, 'review', issue && (issue.impact || issue.check))
      }
      if (progress) {
        add('overview.counts.blocked', progress.blocked, 'board')
        add('overview.counts.doneUnverified', progress.doneUnverified, 'board')
      }
      return h('section', { className: 'wb-inbox' },
        h('h3', { className: 'wb-card-title' }, t('nav.attention')),
        rows.length ? h('ul', { className: 'wb-list' }, rows) : null,
        canLoad && !inbox ? h(LoadingRow, { label: t('panel.loading') })
          : inbox && inbox.failed ? h('div', { className: 'wb-row', role: 'status' }, t('nav.reviewError'),
              h('button', { className: 'wb-btn', type: 'button', 'data-size': 'sm', onClick: () => setRetry((n) => n + 1) }, t('panel.retry')))
          : !rows.length ? h('span', { className: 'wb-secondary' }, t('nav.clear')) : null,
      )
    }

    function OverviewTab(props) {
      const {
        t, runtime, norm, treeData, maps, selected, setSelected, setTab, root, lang, actions, refreshToken,
        onEnterPM, enterBusy, onOpenDocument, onSelectRow, pendingCount, currentPmDshSessionId,
      } = props
      const counts = projectCounts(norm)
      const progress = projectProgress(norm)
      const pm = findPMSession(norm)
      const recent = norm.recentTimeline.slice().sort((a, b) => Number(b.seq || 0) - Number(a.seq || 0)).slice(0, 3)
      return h('div', { className: 'wb-home' },
        selected ? h(NodeDetail, {
          t, runtime, norm, treeData, maps, selected, setSelected, setTab, language: lang,
          onEnterPM, enterBusy, onOpenDocument, onSelectRow, currentPmDshSessionId,
        }) : null,
        progress ? h('section', { className: 'wb-progress' },
          h('div', { className: 'wb-progress-head' },
            h('strong', { className: 'wb-progress-value' }, String(progress.percent) + '%'),
            h('span', { className: 'wb-progress-label' }, t('overview.progressDetail', {
              verified: String(progress.verified), total: String(progress.total),
            })),
            h('span', { className: 'wb-progress-sub' }, t('overview.counts.inFlight') + ' ' + progress.inFlight),
          ),
          h('div', { className: 'wb-progress-bar', role: 'progressbar', 'aria-label': t('overview.progress'), 'aria-valuenow': progress.percent, 'aria-valuemin': 0, 'aria-valuemax': 100 },
            h('span', { className: 'wb-progress-fill', style: { width: progress.percent + '%' } })),
        ) : h('div', { className: 'wb-counts' }, ['slices', 'tasks', 'sessions', 'documents'].map((id) =>
          h(CountCard, { key: id, value: counts[id], label: t('overview.counts.' + id) }))),
        h(AttentionInbox, { t, root, actions, refreshToken, norm, pendingCount, progress, setTab }),
        h(SectionCard, {
          title: t('overview.recent'),
          actions: h('button', { type: 'button', className: 'wb-btn', 'data-size': 'sm', 'data-variant': 'ghost', onClick: () => setTab('timeline') }, t('overview.openTimeline'), h(Chevron, { open: false })),
        },
          recent.length === 0 ? h('span', { className: 'wb-muted' }, t('timeline.empty'))
            : h('ul', { className: 'wb-events' }, recent.map((event) => h(EventRowItem, {
                key: String(event.seq), t, event, maps, lang, compact: true,
              }))),
        ),
        h('details', { className: 'wb-fold' }, h('summary', null, t('overview.stages')),
          h(StageList, { t, norm, treeData, onSelectRow })),
        h('details', { className: 'wb-fold' }, h('summary', null, t('notes.title')),
          h(NotesCard, { t, norm, root, actions })),
        h('details', { className: 'wb-fold' }, h('summary', null, t('nav.details')),
          h('dl', { className: 'wb-kv' },
            norm.project && norm.project.period ? h(Field, { label: t('panel.header.period') }, norm.project.period) : null,
            h(Field, { label: t('overview.pm') }, pm ? h(StatusBadge, { t, status: pm.status }) : t('overview.pmNone')),
            pm ? h(Field, { label: t('node.fields.provider') }, pm.provider) : null,
            pm ? h(Field, { label: t('node.fields.model') }, pm.model) : null,
            pm ? h(Field, { label: t('node.fields.created') }, formatFullTime(pm.startedAt, lang)) : null,
          )),
      )
    }

    /** Human label for a selected tree node kind, reusing the shipped view labels. */
    function nodeKindLabel(kind, t) {
      if (kind === 'stage') return t('panel.header.stage')
      if (kind === 'slice') return t('overview.counts.slices')
      if (kind === 'task') return t('overview.counts.tasks')
      if (kind === 'session') return t('overview.counts.sessions')
      if (kind === 'document') return t('overview.counts.documents')
      if (kind === 'decision') return t('tabs.decisions')
      if (kind === 'evidence') return t('tree.section.evidence')
      return kind
    }

    /** Related objects of one slice, grouped for the node detail card. */
    function relatedObjects(treeData, sliceId) {
      const of = (list) => (Array.isArray(list) ? list.filter((item) => item && item.sliceId === sliceId) : [])
      return {
        tasks: of(treeData.tasks),
        sessions: of(treeData.sessions),
        documents: of(treeData.documents),
        decisions: of(treeData.decisions),
        evidence: of(treeData.evidence),
      }
    }

    /** Detail card for the node selected in the tree (or opened from a tab). */
    function NodeDetail(props) {
      const {
        t, norm, treeData, maps, selected, setTab, language, onEnterPM, enterBusy,
        onOpenDocument, onSelectRow, runtime, currentPmDshSessionId,
      } = props
      if (!selected || !selected.kind) return null
      const kind = selected.kind
      const node = selected.node || {}
      const stage = selected.stage
      const slice = selected.slice
      const sliceId = slice ? slice.id : node.sliceId
      const sliceTitle = sliceId && maps.sliceTitles.get(sliceId) ? maps.sliceTitles.get(sliceId) : ''
      const sessionTitles = maps.sessionTitles || new Map()
      const relatedEvents = norm.recentTimeline
        .filter((event) => (node.id && event.subjectId === node.id) || (sliceId && event.sliceId === sliceId))
        .sort((left, right) => Number(right.seq || 0) - Number(left.seq || 0))
        .slice(0, 6)
      const title = node.title || node.name || node.key || node.question || node.id || ''
      const actions = []
      if (kind === 'document' && node.id) {
        actions.push(h('button', {
          type: 'button', className: 'wb-btn', 'data-size': 'sm', 'data-variant': 'primary',
          onClick: () => onOpenDocument(node.id),
        }, t('node.openDoc')))
      }
      if (kind === 'session') {
        const isCurrentPm = Boolean(node.status === 'active' && currentPmDshSessionId && node.dshSessionId === currentPmDshSessionId)
        if (isCurrentPm) {
          actions.push(h('button', {
            type: 'button', className: 'wb-btn', 'data-size': 'sm', 'data-variant': 'primary',
            'data-pm-entry': 'overview-node', onClick: onEnterPM, disabled: enterBusy,
          }, '和项目 PM 对话'))
        } else if (node.dshSessionId && runtime) {
          actions.push(h('button', {
            type: 'button', className: 'wb-btn', 'data-size': 'sm',
            title: node.kind === 'pm' ? '查看已归档的旧对话；不会切换当前 PM' : t('sessions.openHint'),
            onClick: () => runtime.openSession(node.dshSessionId),
          }, node.kind === 'pm' ? '查看历史对话' : t('node.openSession')))
        }
        if (node.handoffId) {
          const handoff = findDocumentById(norm.tree, node.handoffId)
          if (handoff) {
            actions.push(h('button', {
              type: 'button', className: 'wb-btn', 'data-size': 'sm',
              onClick: () => onOpenDocument(handoff.id),
            }, t('sessions.handoff')))
          }
        }
      }
      if (kind === 'decision') {
        actions.push(h('button', { type: 'button', className: 'wb-btn', 'data-size': 'sm', onClick: () => setTab('decisions') }, t('decisions.title')))
      }
      if (kind === 'stage' && onSelectRow) {
        actions.push(h('button', {
          type: 'button', className: 'wb-btn', 'data-size': 'sm',
          onClick: () => onSelectRow({ key: 'stage:' + (stage.id || stage.key), kind: 'stage', node: stage, stage, slice: null }),
        }, t('node.detail')))
      }

      let fields = null
      if (kind === 'stage' && stage) {
        fields = h('dl', { className: 'wb-kv' },
          h(Field, { label: t('node.fields.id') }, h('span', { className: 'wb-mono' }, stage.id)),
          h(Field, { label: t('node.fields.status') }, h(StatusBadge, { t, status: stage.status })),
          h(Field, { label: 'gate' }, stage.gate || '—'),
          h(Field, { label: t('node.fields.started') }, formatFullTime(stage.startedAt, language)),
          h(Field, { label: t('node.fields.ended') }, formatFullTime(stage.endedAt, language)),
        )
      } else if (kind === 'slice' && slice) {
        fields = h(Fragment, null,
          h('dl', { className: 'wb-kv' },
            h(Field, { label: t('node.fields.id') }, h('span', { className: 'wb-mono' }, slice.id)),
            h(Field, { label: t('node.fields.type') }, slice.type),
            h(Field, { label: t('node.fields.status') }, h(StatusBadge, { t, status: slice.status })),
            h(Field, { label: t('node.fields.ownerRole') }, slice.ownerRole),
            h(Field, { label: t('node.fields.ownerSession') }, slice.ownerSession ? (sessionTitles.get(slice.ownerSession) || slice.ownerSession) : ''),
            h(Field, { label: t('node.fields.acceptance') }, slice.acceptance ? JSON.stringify(slice.acceptance) : ''),
            h(Field, { label: t('node.fields.handoff') }, slice.currentHandoff),
            h(Field, { label: t('node.fields.updated') }, formatFullTime(slice.updatedAt, language)),
          ),
          h('hr', { className: 'wb-sep' }),
          h('h4', { className: 'wb-section-title' }, t('node.children')),
          renderRelated({
            t, treeData, sliceId, slice: selected.slice, stage: selected.stage,
            related: relatedObjects(treeData, sliceId), onOpenDocument, onSelectRow, setTab, maps, language,
          }),
        )
      } else if (kind === 'task' && node) {
        fields = h('dl', { className: 'wb-kv' },
          h(Field, { label: t('node.fields.id') }, h('span', { className: 'wb-mono' }, node.id)),
          h(Field, { label: t('node.fields.status') }, h(StatusBadge, { t, status: node.status })),
          h(Field, { label: t('sessions.slice') }, sliceTitle || sliceId),
          h(Field, { label: t('node.fields.ownerSession') }, node.assigneeSession ? (sessionTitles.get(node.assigneeSession) || node.assigneeSession) : ''),
          h(Field, { label: t('node.fields.acceptance') }, node.acceptance ? JSON.stringify(node.acceptance) : ''),
          h(Field, { label: t('node.fields.created') }, formatFullTime(node.createdAt, language)),
          h(Field, { label: t('node.fields.updated') }, formatFullTime(node.updatedAt, language)),
        )
      } else if (kind === 'session' && node) {
        fields = h('dl', { className: 'wb-kv' },
          h(Field, { label: t('node.fields.id') }, h('span', { className: 'wb-mono' }, node.id)),
          h(Field, { label: t('node.fields.kind') }, t(sessionKindKey(node.kind))),
          h(Field, { label: t('node.fields.role') }, node.role),
          h(Field, { label: t('sessions.slice') }, sliceTitle || sliceId),
          h(Field, { label: t('node.fields.provider') }, node.provider),
          h(Field, { label: t('node.fields.model') }, node.model),
          h(Field, { label: t('node.fields.status') }, h(StatusBadge, { t, status: node.status })),
          h(Field, { label: t('node.fields.started') }, formatFullTime(node.startedAt, language)),
          h(Field, { label: t('node.fields.ended') }, formatFullTime(node.endedAt, language)),
          h(Field, { label: t('node.fields.dshSession') }, node.dshSessionId ? h('span', { className: 'wb-mono' }, node.dshSessionId) : t('sessions.noDshSession')),
        )
      } else if (kind === 'document' && node) {
        fields = h('dl', { className: 'wb-kv' },
          h(Field, { label: t('node.fields.id') }, h('span', { className: 'wb-mono' }, node.id)),
          h(Field, { label: t('node.fields.type') }, docTypeLabel(node.type, t)),
          h(Field, { label: t('node.fields.logicalKey') }, h('span', { className: 'wb-mono' }, node.logicalKey)),
          h(Field, { label: t('sessions.slice') }, sliceTitle || sliceId),
          h(Field, { label: t('node.fields.currentVersion') }, 'v' + String(node.currentVersion === undefined ? 0 : node.currentVersion)),
          h(Field, { label: t('node.fields.status') }, h(StatusBadge, { t, status: node.status })),
          h(Field, { label: t('node.fields.ownerSession') }, node.ownerSession ? (sessionTitles.get(node.ownerSession) || node.ownerSession) : ''),
          h(Field, { label: t('node.fields.updated') }, formatFullTime(node.updatedAt, language)),
        )
      } else if (kind === 'decision' && node) {
        fields = h(Fragment, null,
          h('dl', { className: 'wb-kv' },
            h(Field, { label: t('node.fields.id') }, h('span', { className: 'wb-mono' }, node.id)),
            h(Field, { label: t('decisions.kind.decision') }, node.kind === 'gate' ? t('decisions.kind.gate') : t('decisions.kind.decision')),
            h(Field, { label: t('node.fields.status') }, h(StatusBadge, { t, status: node.status })),
            h(Field, { label: t('node.fields.irreversible') }, node.irreversible ? t('common.yes') : t('common.no')),
            h(Field, { label: t('node.fields.recommended') }, node.recommended),
            h(Field, { label: t('node.fields.consequences') }, node.consequences),
            h(Field, { label: t('decisions.resolvedBy') }, node.decidedBy),
            h(Field, { label: t('decisions.decidedAt') }, formatFullTime(node.decidedAt, language)),
            h(Field, { label: t('node.fields.created') }, formatFullTime(node.createdAt, language)),
          ),
          h('hr', { className: 'wb-sep' }),
          h('p', { className: 'wb-decision-question' }, node.question || ''),
        )
      } else if (kind === 'evidence' && node) {
        fields = h('dl', { className: 'wb-kv' },
          h(Field, { label: t('node.fields.id') }, h('span', { className: 'wb-mono' }, node.id)),
          h(Field, { label: t('node.fields.kind') }, node.kind),
          h(Field, { label: t('sessions.slice') }, sliceTitle || sliceId),
          h(Field, { label: t('node.fields.uri') }, node.uri),
          h(Field, { label: t('node.fields.command') }, node.command ? h('span', { className: 'wb-mono' }, node.command) : ''),
          h(Field, { label: t('node.fields.result') }, node.resultSummary),
          h(Field, { label: t('node.fields.hash') }, node.contentHash ? h('span', { className: 'wb-mono' }, node.contentHash) : ''),
          h(Field, { label: t('node.fields.created') }, formatFullTime(node.createdAt, language)),
        )
      }

      return h(SectionCard, {
        title: t('node.detail'),
        subtitle: nodeKindLabel(kind, t) + (title ? ' · ' + truncate(title, 80) : ''),
        actions: actions.length > 0 ? actions : null,
      },
        fields,
        relatedEvents.length > 0
          ? h(Fragment, null,
              h('hr', { className: 'wb-sep' }),
              h('h4', { className: 'wb-section-title' }, t('timeline.title')),
              h('ul', { className: 'wb-events' }, relatedEvents.map((event) => h(EventRowItem, {
                key: String(event.seq), t, event, maps, lang: language, raw: false,
              }))),
            )
          : null,
      )
    }

    /** Compact related-object sections used by the slice node detail. */
    function renderRelated(props) {
      const { t, related, onOpenDocument, onSelectRow, setTab, maps } = props
      const groups = [
        { key: 'tasks', label: 'tree.section.tasks', kind: 'task' },
        { key: 'sessions', label: 'tree.section.sessions', kind: 'session' },
        { key: 'documents', label: 'tree.section.documents', kind: 'document' },
        { key: 'decisions', label: 'tree.section.decisions', kind: 'decision' },
        { key: 'evidence', label: 'tree.section.evidence', kind: 'evidence' },
      ]
      const sections = groups
        .map((group) => ({ group, items: related[group.key] || [] }))
        .filter((entry) => entry.items.length > 0)
      if (sections.length === 0) return h('p', { className: 'wb-muted' }, t('node.noChildren'))
      const sessionTitles = (maps && maps.sessionTitles) || new Map()
      return h('div', { className: 'wb-stack' }, sections.map(({ group, items }) => h('div', { key: group.key },
        h('h4', { className: 'wb-section-title' }, t(group.label) + ' (' + String(items.length) + ')'),
        h('ul', { className: 'wb-list' }, items.slice(0, 12).map((item) => {
          const label = item.title || item.name || item.resultSummary || item.logicalKey || item.id
          const sub = group.kind === 'session'
            ? [item.role, item.model, item.status].filter(Boolean).join(' · ')
            : group.kind === 'document'
              ? [docTypeLabel(item.type, t), 'v' + String(item.currentVersion === undefined ? 0 : item.currentVersion), item.status].filter(Boolean).join(' · ')
              : [item.status, item.kind].filter(Boolean).join(' · ')
          const onClick = () => {
            if (group.kind === 'document') onOpenDocument(item.id)
            else if (group.kind === 'decision') setTab('decisions')
            else if (group.kind === 'session') setTab('sessions')
            else onSelectRow({
              key: group.kind + ':' + item.id, kind: group.kind, node: item,
              slice: props.slice, stage: props.stage, group: group.key,
            })
          }
          return h('li', { key: item.id }, h('button', { type: 'button', className: 'wb-linkrow', onClick },
            h('span', { className: 'wb-list-main' },
              h('span', { className: 'wb-list-title' }, truncate(label, 90)),
              sub ? h('span', { className: 'wb-list-sub' }, sub) : null,
            ),
          ))
        })),
      )))
    }

    /** Read-only session roster (Team transcript is deliberately deferred by the UI architecture). */
    function SessionsTab(props) {
      const {
        t, runtime, norm, treeData, maps, selected, onOpenDocument, project, lang,
        onEnterPM, pmBusy, currentPmDshSessionId,
      } = props
      const [sliceOnly, setSliceOnly] = React.useState(true)
      const selectedSliceId = selected && selected.slice
        ? selected.slice.id
        : selected && selected.node && selected.node.sliceId
          ? selected.node.sliceId
          : undefined
      const filterId = sliceOnly && selectedSliceId ? selectedSliceId : undefined
      const all = norm.sessions.length > 0 ? norm.sessions : treeData.sessions
      const rows = sortSessions(all.filter((row) => !filterId || row.sliceId === filterId))
      const sliceTitles = (maps && maps.sliceTitles) || new Map()
      const isCurrentPmRow = (row) => Boolean(row && row.status === 'active' && currentPmDshSessionId && row.dshSessionId === currentPmDshSessionId)
      const openRow = (row) => {
        if (!row || !row.dshSessionId) return
        if (isCurrentPmRow(row)) {
          if (typeof onEnterPM === 'function') return onEnterPM()
          return
        }
        // 历史 PM、task、qa、bot 主会话都只是查看既有会话；不会新建或改写绑定。
        runtime.openSession(row.dshSessionId)
      }
      return h('div', { className: 'wb-stack' },
        h('div', { className: 'wb-banner' },
          h('span', { className: 'wb-banner-grow' },
            '这里用于回看项目会话。想继续推进工作，请回到消息页或点右侧按钮找当前 PM。'),
          h('button', {
            type: 'button', className: 'wb-btn', 'data-size': 'sm', 'data-pm-entry': 'sessions-banner',
            onClick: () => onEnterPM && onEnterPM(),
            disabled: pmBusy === true || typeof onEnterPM !== 'function',
          }, pmBusy ? '正在打开 PM 对话…' : '和项目 PM 对话'),
        ),
        h('div', { className: 'wb-filters' },
          filterId
            ? h(Fragment, null,
                h('span', { className: 'wb-muted' }, t('sessions.filterSlice', { slice: sliceTitles.get(filterId) || filterId })),
                h('button', { type: 'button', className: 'wb-btn', 'data-size': 'sm', onClick: () => setSliceOnly(false) }, t('sessions.allSlices')),
              )
            : selectedSliceId
              ? h('button', { type: 'button', className: 'wb-btn', 'data-size': 'sm', onClick: () => setSliceOnly(true) }, t('sessions.filterSlice', { slice: sliceTitles.get(selectedSliceId) || selectedSliceId }))
              : null,
          h('span', { className: 'wb-muted' }, t('sessions.emptyHint')),
        ),
        rows.length === 0
          ? h(EmptyState, { title: filterId ? t('sessions.emptySlice') : t('sessions.empty') })
          : h('ul', { className: 'wb-list' }, rows.map((row) => {
              const currentPm = isCurrentPmRow(row)
              const isPmLike = row.kind === 'pm' || currentPm
              const historyPm = row.kind === 'pm' && !currentPm
              const handoff = row.handoffId ? findDocumentById(norm.tree, row.handoffId) : undefined
              const started = row.startedAt ? formatTime(row.startedAt, lang) : ''
              const story = sessionFailureStory(row)
              return h('li', { key: row.id, className: 'wb-list-row' },
                h('div', { className: 'wb-list-main' },
                  h('span', { className: 'wb-list-title' },
                    row.name || row.id,
                    ' ',
                    h(Badge, { tone: isPmLike ? 'busy' : 'neutral' }, currentPm ? '当前 PM' : t(sessionKindKey(row.kind))),
                    historyPm ? h(Badge, { tone: 'neutral' }, '历史') : null,
                    row.role ? h(Badge, null, row.role) : null,
                  ),
                  (() => {
                    return h('span', { className: 'wb-list-sub' },
                      [
                        row.sliceId ? (sliceTitles.get(row.sliceId) || row.sliceId) : '',
                        row.provider || row.model ? [row.provider, row.model].filter(Boolean).join('/') : '',
                        statusLabel(row.status, t),
                        started ? t('sessions.started', { time: started }) : '',
                      ].filter(Boolean).join(' · '),
                    )
                  })(),
                  (() => {
                    // 存活徽标：只对 active 有意义。stale 直接喊「失联 N 分钟无心跳」。
                    if (row.status !== 'active') return null
                    const live = livenessOfSession(row, t)
                    return h('span', { className: 'wb-list-sub' },
                      h(Badge, { tone: live.tone }, live.label),
                    )
                  })(),
                  story ? h('div', { className: 'wb-recovery', 'data-session-failure': row.failureCode || row.status },
                    h('strong', null, story.title),
                    h('span', null, '已有内容：' + story.keep),
                    h('span', null, '下一步：' + story.next),
                    h('details', { className: 'wb-error-details' },
                      h('summary', null, '查看技术详情'),
                      h('pre', { className: 'wb-event-raw' }, [
                        '状态：' + String(row.status || '') + ' · 错误码：' + String(row.failureCode || '—'),
                        row.failureDetail ? '原始信息：' + String(row.failureDetail) : '',
                        row.failureAt ? '发生时间：' + String(row.failureAt) : '',
                      ].filter(Boolean).join('\n'))),
                  ) : null,
                  h('span', { className: 'wb-list-sub' },
                    row.dshSessionId ? h('span', { className: 'wb-mono' }, row.dshSessionId) : t('sessions.noDshSession'),
                  ),
                ),
                h('div', { className: 'wb-list-actions' },
                  row.dshSessionId
                    ? h('button', {
                        type: 'button', className: 'wb-btn', 'data-size': 'sm',
                        'data-pm-entry': currentPm ? 'sessions-row' : undefined,
                        title: currentPm ? '打开当前 PM 的主对话' : historyPm ? '查看已归档的旧对话；不会切换当前 PM' : t('sessions.openHint'),
                        disabled: currentPm && pmBusy === true,
                        onClick: () => openRow(row),
                      }, currentPm ? '和项目 PM 对话' : historyPm ? '查看历史对话' : '查看会话')
                    : null,
                  handoff
                    ? h('button', { type: 'button', className: 'wb-btn', 'data-size': 'sm', onClick: () => onOpenDocument(handoff.id) }, t('sessions.handoff'))
                    : null,
                ),
              )
            })),
      )
    }

    /** Render parsed DB document blocks without HTML injection. */
    function DocumentBody(props) {
      const blocks = props.blocks || []
      return h('div', { className: 'wb-doc-body' }, blocks.map((block, index) => {
        if (block.type === 'hr') return h('hr', { key: index, className: 'wb-doc-block', 'data-type': 'hr' })
        return h('p', {
          key: index,
          className: 'wb-doc-block',
          'data-type': block.type,
        }, block.text === '' ? '\u00a0' : block.text)
      }))
    }

    /** Documents list + DB-only preview with read-only version switching. */
    function DocumentsTab(props) {
      const { t, norm, treeData, maps, selected, docState, loadDoc, lang, onBackToList, filterSelected } = props
      const [sliceOnly, setSliceOnly] = React.useState(true)
      const selectedSliceId = selected && selected.slice
        ? selected.slice.id
        : selected && selected.node && selected.node.sliceId
          ? selected.node.sliceId
          : undefined
      const filterId = filterSelected === false ? undefined : (sliceOnly && selectedSliceId ? selectedSliceId : undefined)
      const sliceTitles = (maps && maps.sliceTitles) || new Map()
      const docs = treeData.documents
        .filter((doc) => !filterId || doc.sliceId === filterId)
        .slice()
        .sort((left, right) => String(right.updatedAt || '').localeCompare(String(left.updatedAt || '')))

      if (docState && docState.id && docState.phase !== 'idle') {
        return h(DocumentPreview, { t, docState, loadDoc, onBackToList, lang })
      }
      return h('div', { className: 'wb-stack' },
        h('div', { className: 'wb-doc-filter' },
          filterId
            ? h(Fragment, null,
                h('span', { className: 'wb-muted' }, t('documents.filterSlice', { slice: sliceTitles.get(filterId) || filterId })),
                h('button', { type: 'button', className: 'wb-btn', 'data-size': 'sm', onClick: () => setSliceOnly(false) }, t('documents.filterClear')),
              )
            : selectedSliceId
              ? h('button', { type: 'button', className: 'wb-btn', 'data-size': 'sm', onClick: () => setSliceOnly(true) }, t('documents.filterSlice', { slice: sliceTitles.get(selectedSliceId) || selectedSliceId }))
              : null,
          h('span', { className: 'wb-muted' }, t('documents.select')),
        ),
        docs.length === 0
          ? h(EmptyState, { title: filterId ? t('documents.emptySlice') : t('documents.empty') })
          : h('ul', { className: 'wb-list' }, docs.map((doc) => h('li', { key: doc.id, className: 'wb-list-row' },
              h('button', {
                type: 'button', className: 'wb-linkrow',
                onClick: () => loadDoc(doc.id),
              },
                h('span', { className: 'wb-list-main' },
                  h('span', { className: 'wb-list-title' }, doc.title || doc.logicalKey || doc.id),
                  h('span', { className: 'wb-list-sub' },
                    [
                      docTypeLabel(doc.type, t),
                      doc.sliceId ? (sliceTitles.get(doc.sliceId) || doc.sliceId) : '',
                      'v' + String(doc.currentVersion === undefined ? 0 : doc.currentVersion),
                      statusLabel(doc.status, t),
                    ].filter(Boolean).join(' · '),
                  ),
                ),
                doc.status === 'frozen' ? h(Badge, { tone: 'success' }, t('documents.frozen')) : null,
              ),
            ))),
      )
    }

    /** DB document preview: metadata, version switcher, safe block rendering. */
    function DocumentPreview(props) {
      const { t, docState, loadDoc, onBackToList, lang } = props
      const data = docState.data || {}
      const doc = data.doc || {}
      const versions = Array.isArray(data.versions) ? data.versions : []
      const version = data.version !== undefined ? data.version : docState.version
      const frozen = data.frozen === true || doc.status === 'frozen'
      const blocks = React.useMemo(() => parseDocContent(data.content), [data.content])
      return h('div', { className: 'wb-stack' },
        h('div', { className: 'wb-controls' },
          h('button', { type: 'button', className: 'wb-btn', 'data-size': 'sm', onClick: onBackToList },
            h(BackIcon), h('span', null, t('documents.back'))),
          h('span', { className: 'wb-muted' }, t('documents.title')),
        ),
        h('section', { className: 'wb-doc-preview' },
          h('div', { className: 'wb-doc-header' },
            h('h3', { className: 'wb-card-title' }, doc.title || doc.logicalKey || String(docState.id || '')),
            h('span', { className: 'wb-badges' },
              h(Badge, null, docTypeLabel(doc.type, t)),
              h(Badge, { tone: frozen ? 'success' : 'warn' }, frozen ? t('documents.frozen') : t('documents.version', { version: String(version === undefined ? 0 : version) })),
              h(StatusBadge, { t, status: doc.status }),
            ),
          ),
          h('div', { className: 'wb-doc-meta' },
            h('span', null, t('node.fields.logicalKey') + ': ' + String(doc.logicalKey || '—')),
            h('span', null, t('documents.author') + ': ' + String(doc.ownerSession || '—')),
            h('span', null, t('documents.created') + ': ' + (formatFullTime(doc.updatedAt || doc.createdAt, lang) || '—')),
          ),
          versions.length > 0
            ? h('div', { className: 'wb-doc-filter' },
                h('label', { className: 'wb-filter' },
                  h('span', null, t('documents.versionLabel')),
                  h('select', {
                    className: 'wb-select',
                    'aria-label': t('documents.versionSelect'),
                    value: String(version === undefined ? '' : version),
                    onChange: (event) => {
                      const next = Number(event.target.value)
                      loadDoc(docState.id, Number.isFinite(next) ? next : undefined)
                    },
                  }, versions.map((item) => h('option', { key: String(item.version), value: String(item.version) },
                    'v' + String(item.version)
                      + (item.frozen ? ' · ' + t('documents.frozen') : '')
                      + (item.createdAt ? ' · ' + formatTime(item.createdAt, lang) : ''),
                  ))),
                ),
                h('span', { className: 'wb-muted' }, t('documents.versionSelect')),
              )
            : null,
          docState.phase === 'loading'
            ? h(LoadingRow, { label: t('documents.loading') })
            : docState.phase === 'error'
              ? h(ErrorBanner, {
                  t, error: docState.error, title: t('documents.error'),
                  onRetry: () => loadDoc(docState.id, docState.version),
                })
              : blocks.length === 1 && blocks[0].type === 'p' && blocks[0].text === ''
                ? h('p', { className: 'wb-muted' }, t('documents.noContent'))
                : h(DocumentBody, { blocks }),
        ),
      )
    }

    /** One pending decision card: question, options, recommendation, consequences, human actions. */
    function DecisionCard(props) {
      const { t, decision, onApprove, onReject, lang, sliceTitle } = props
      const { hub, runtime } = props
      const options = decisionOptions(decision)
      // 选中项：先取用户在本卡上的选择，没有就退回「推荐项」，再没有就是"必须自己选"。
      const [picked, setPicked] = React.useState(undefined)
      const chosen = picked !== undefined ? picked : defaultAnswerOf(decision, options)
      const chosenOption = options.find((option) => option.value === chosen)
      const mustChoose = options.length > 0 && chosenOption === undefined
      const choiceLabel = chosenOption ? chosenOption.value + ' · ' + chosenOption.label : ''
      return h('article', { className: 'wb-decision', 'data-irreversible': decision.irreversible ? 'true' : 'false' },
        h('div', { className: 'wb-decision-title' },
          h('span', null, decision.title || decision.id),
          h(Badge, { tone: decision.kind === 'gate' ? 'busy' : 'neutral' },
            decision.kind === 'gate' ? t('decisions.kind.gate') : t('decisions.kind.decision')),
          decision.gate ? h(Badge, null, t('decisions.gate', { gate: decision.gate })) : null,
          sliceTitle ? h(Badge, null, sliceTitle) : null,
          decision.irreversible ? h(Badge, { tone: 'warn' }, t('decisions.irreversible')) : null,
          decision.highImpact === true && !decision.irreversible ? h(Badge, { tone: 'warn' }, t('decisions.highImpact')) : null,
          h(StatusBadge, { t, status: decision.status }),
        ),
        decision.question ? h('p', { className: 'wb-decision-question' }, decision.question) : null,
        options.length > 0
          ? h('ul', { className: 'wb-options', role: 'radiogroup', 'aria-label': t('decisions.options') },
              options.map((option) => {
                const isChosen = option.value === chosen
                return h('li', {
                  key: option.value,
                  className: 'wb-option',
                  'data-recommended': isRecommendedOption(option, decision.recommended) ? 'true' : 'false',
                  'data-chosen': isChosen ? 'true' : 'false',
                },
                  h('button', {
                    type: 'button',
                    role: 'radio',
                    'aria-checked': isChosen ? 'true' : 'false',
                    className: 'wb-option-pick',
                    onClick: () => setPicked(option.value),
                  },
                    h('span', { className: 'wb-option-value' }, option.value),
                  ),
                  h('span', { className: 'wb-option-body' },
                    h('button', {
                      type: 'button',
                      className: 'wb-option-label',
                      onClick: () => setPicked(option.value),
                    }, option.label),
                    option.description ? h('span', { className: 'wb-list-sub' }, option.description) : null,
                  ),
                  isRecommendedOption(option, decision.recommended) ? h(Badge, { tone: 'busy' }, t('decisions.recommended')) : null,
                )
              }))
          : null,
        decision.recommended && options.length === 0
          ? h('p', { className: 'wb-muted' }, t('decisions.recommended') + ': ' + String(decision.recommended))
          : null,
        // 把「这次批准的是什么」写死在按钮上方，避免"批准"指向不清。
        options.length > 0
          ? h('p', { className: 'wb-decision-target' },
              h('span', { className: 'wb-decision-target-label' }, t('decisions.youAreApproving')),
              chosenOption
                ? h('strong', { className: 'wb-decision-target-value' }, choiceLabel)
                : h('span', { className: 'wb-muted' }, t('decisions.chooseFirst')))
          : null,
        decision.consequences
          ? h('p', { className: 'wb-decision-question' }, t('decisions.consequences') + ': ' + String(decision.consequences))
          : null,
        h('div', { className: 'wb-card-actions' },
          h('button', {
            type: 'button',
            className: 'wb-btn',
            'data-variant': 'primary',
            // 没选出选项时按钮 disabled：不允许"批准了但不知道批的哪一条"。
            disabled: mustChoose,
            title: mustChoose ? t('decisions.chooseFirst') : t('decisions.approveHint', { choice: choiceLabel }),
            onClick: () => onApprove(decision, chosen),
          }, mustChoose
            ? t('decisions.approve')
            : t('decisions.approveChoice', { choice: chosenOption.value })),
          // 控制面账本当前裁决 API 只有「选定答案并确认批准」，没有等价的驳回动作；不展示会误发成批准的按钮。
          decision._ledger === 'control' ? null : h('button', { type: 'button', className: 'wb-btn', 'data-variant': 'danger', onClick: () => onReject(decision, chosen) }, t('decisions.reject')),
          h('span', { className: 'wb-muted' }, formatTime(decision.createdAt, lang)),
        ),
      )
    }

    /** Decision inbox: pending cards with approve/reject (irreversible needs a second confirmation). */
    function DecisionsTab(props) {
      const { t, actions, hub, norm, treeData, maps, selected, root, lang } = props
      const [confirm, setConfirm] = React.useState(null)
      const [rationale, setRationale] = React.useState('')
      const [irreversibleChecked, setIrreversibleChecked] = React.useState(false)
      const [busy, setBusy] = React.useState(false)
      const [failure, setFailure] = React.useState(null)
      const [notice, setNotice] = React.useState(null)
      // 导出未导全时的补偿入口（阶段已推进，缺的是可再生文件）。
      const [exportReplay, setExportReplay] = React.useState(null)
      const [replayBusy, setReplayBusy] = React.useState(false)
      const sliceTitles = (maps && maps.sliceTitles) || new Map()
      const selectedSliceId = selected && selected.slice
        ? selected.slice.id
        : selected && selected.node && selected.node.sliceId
          ? selected.node.sliceId
          : undefined
      const pending = norm.pendingDecisions.filter((decision) => !selectedSliceId || !decision.sliceId || decision.sliceId === selectedSliceId)
      const allDecisions = [...(treeData.decisions.length > 0 ? treeData.decisions : []), ...(norm.resolvedControlDecisions || [])]
      const resolved = allDecisions
        .filter((decision) => ['approved', 'rejected', 'expired', 'cancelled'].includes(decision.status))
        .filter((decision) => !selectedSliceId || !decision.sliceId || decision.sliceId === selectedSliceId)
        .slice()
        .sort((left, right) => String(right.decidedAt || right.createdAt || '').localeCompare(String(left.decidedAt || left.createdAt || '')))

      const startConfirm = (decision, action, answer) => {
        setConfirm({ decision, action, answer })
        setRationale('')
        setIrreversibleChecked(false)
        setFailure(null)
        setNotice(null)
      }
      const closeConfirm = () => {
        if (busy) return
        setConfirm(null)
        setFailure(null)
      }
      const submit = async () => {
        if (!confirm) return
        setBusy(true)
        setFailure(null)
        try {
          if (confirm.decision._ledger === 'control' && confirm.action !== 'approved') throw new Error('控制面决策当前只支持确认批准；驳回必须走对应受控 API，不能把驳回误发成批准')
          // 两套账本同一人工入口、不同裁决路径：控制面走 /control decide（服务端期限/revision/CAS/confirmed 守卫），
          // 旧文档级决策保持 /decision。界面不能把控制决策偷偷发到 legacy 账本。
          const outcome = confirm.decision._ledger === 'control'
            ? await actions.controlAction({
                root, action: 'decide', id: confirm.decision.id, answer: confirm.answer,
                // 控制面 decide 要求高影响/批准类动作必须带 confirmed=true；用户已通过“批准 A → 确认批准”的显式二次确认。
                decidedBy: 'panel', rationale: rationale.trim(), confirmed: true,
                expectedRevision: confirm.decision.revision,
              })
            : await actions.submitDecision({
                root,
                id: confirm.decision.id,
                status: confirm.action,
                // answer 只有在「有选项且选了」时才发；门禁这类无选项决策保持 undefined。
                answer: confirm.answer,
                rationale: rationale.trim(),
                // 主账本守卫对不可逆与高影响都要求 confirmed=true；与服务端同口径，不能只认 irreversible。
                confirmed: legacyDecisionConfirmed(confirm.decision, irreversibleChecked),
              })
          setConfirm(null)
          // 导出失败不能显示成「一切成功」：阶段已推进，但文件没导全。
          // 如实告诉人「可补偿」，并给出可点的重放动作（而不是让人去翻日志）。
          const exportResult = outcome && outcome.exportResult
          if (exportResult && exportResult.failed > 0) {
            setNotice(t('decisions.successExportPartial', { failed: exportResult.failed }))
            setExportReplay(exportResult.batchId ? { batchId: exportResult.batchId, failed: exportResult.failed } : null)
          } else {
            setNotice(t(confirm.decision && confirm.decision._ledger === 'control' ? 'decisions.successControl' : 'decisions.success'))
            setExportReplay(null)
          }
          if (root) hub.refreshSnapshot(root, true)
        } catch (error) {
          const info = errorInfo(error)
          if (info.code === 'CONFIRM_REQUIRED') setFailure({ code: 'CONFIRM_REQUIRED', message: t('decisions.confirmRequired'), status: info.status })
          else setFailure(error)
        } finally {
          setBusy(false)
        }
      }
      const runExportReplay = async () => {
        if (!root || !exportReplay || replayBusy) return
        setReplayBusy(true)
        try {
          const result = await actions.replayExports({ root, batchId: exportReplay.batchId })
          const remaining = result && typeof result.remaining === 'number' ? result.remaining : 0
          setNotice(t(remaining > 0 ? 'decisions.exportReplayPartial' : 'decisions.exportReplayDone', { remaining }))
          if (remaining === 0) setExportReplay(null)
          hub.refreshSnapshot(root, true)
        } catch (error) {
          setFailure(error)
        } finally {
          setReplayBusy(false)
        }
      }

      const actionLabel = confirm
        ? t(confirm.action === 'approved' ? 'decisions.actionApprove' : 'decisions.actionReject')
        : ''
      const irreversibleBlocked = !!(confirm && confirm.decision.irreversible && !irreversibleChecked)

      const dialog = confirm
        ? h('div', { className: 'wb-overlay', role: 'presentation' },
            h('div', { className: 'wb-modal', role: 'alertdialog', 'aria-modal': 'true', 'aria-label': t('decisions.confirmTitle', { action: actionLabel }) },
              h('h3', { className: 'wb-modal-title' }, t('decisions.confirmTitle', { action: actionLabel })),
              h('p', { className: 'wb-modal-desc' },
                (confirm.decision.title || '') + '\n' + (confirm.decision.question || '')),
              h('div', { className: 'wb-modal-body' },
                confirm.answer
                  ? h('p', { className: 'wb-decision-target' },
                      h('span', { className: 'wb-decision-target-label' }, t('decisions.youAreApproving')),
                      h('strong', { className: 'wb-decision-target-value' },
                        confirm.answer + ' · ' + (decisionOptions(confirm.decision).find((option) => option.value === confirm.answer) || {}).label))
                  : null,
                decisionNeedsConfirmation(confirm.decision)
                  ? h('div', { className: 'wb-warnbox' },
                      h(Dot, { tone: 'warn' }),
                      h('span', null, t(confirm.decision.irreversible
                        ? (confirm.action === 'approved'
                          ? (confirm.decision._ledger === 'control' ? 'decisions.confirmIrreversibleControl' : 'decisions.confirmIrreversible')
                          : 'decisions.confirmIrreversibleReject')
                        : (confirm.action === 'approved' ? 'decisions.confirmHighImpact' : 'decisions.confirmHighImpactReject'))),
                    )
                  : null,
                confirm.decision.irreversible
                  ? h('label', { className: 'wb-check' },
                      h('input', {
                        type: 'checkbox',
                        checked: irreversibleChecked,
                        onChange: (event) => setIrreversibleChecked(event.target.checked),
                      }),
                      h('span', null, t('decisions.confirmCheckbox')),
                    )
                  : null,
                h('div', { className: 'wb-field' },
                  h('span', { className: 'wb-field-label' }, t(confirm.action === 'rejected' ? 'decisions.rationaleReject' : 'decisions.rationale')),
                  h('textarea', {
                    className: 'wb-textarea',
                    value: rationale,
                    onChange: (event) => setRationale(event.target.value),
                    disabled: busy,
                  }),
                ),
                failure ? h(ErrorBanner, { t, error: failure }) : null,
              ),
              h('div', { className: 'wb-modal-footer' },
                h('button', { type: 'button', className: 'wb-btn', onClick: closeConfirm, disabled: busy }, t('decisions.cancel')),
                h('button', {
                  type: 'button',
                  className: 'wb-btn',
                  'data-variant': confirm.action === 'approved' ? 'primary' : 'danger',
                  onClick: submit,
                  disabled: busy || irreversibleBlocked,
                }, busy ? h(Spinner) : null,
                  t(busy ? 'decisions.submitting' : confirm.action === 'approved' ? 'decisions.confirmApprove' : 'decisions.confirmReject')),
              ),
            ),
          )
        : null

      return h('div', { className: 'wb-stack' },
        h('div', { className: 'wb-card-head' },
          h('h3', { className: 'wb-card-title' }, t('decisions.title')),
          h('span', { className: 'wb-muted' }, t('decisions.pending') + ' ' + String(pending.length)),
        ),
        notice ? h(Notice, { tone: 'ok' }, notice) : null,
        // 导出未导全：给一个可点的补偿入口，而不是让人去命令行重放。
        exportReplay
          ? h('div', { className: 'wb-warnbox' },
              h(Dot, { tone: 'warn' }),
              h('span', null, t('decisions.successExportPartial', { failed: exportReplay.failed })),
              h('button', {
                type: 'button',
                className: 'wb-btn wb-btn-ghost',
                disabled: replayBusy,
                onClick: runExportReplay,
              }, t('decisions.exportReplay')),
            )
          : null,
        h('p', { className: 'wb-muted' }, t('decisions.emptyHint')),
        h('h4', { className: 'wb-section-title' }, t('decisions.pending') + ' (' + String(pending.length) + ')'),
        pending.length === 0
          ? h(EmptyState, { title: t('decisions.empty') })
          : h('div', { className: 'wb-stack' }, pending.map((decision) => h(DecisionCard, {
              key: decision.id, t, decision, lang,
              sliceTitle: decision.sliceTitle || (decision.sliceId ? sliceTitles.get(decision.sliceId) : undefined),
              onApprove: (item, answer) => startConfirm(item, 'approved', answer),
              onReject: (item, answer) => startConfirm(item, 'rejected', answer),
            }))),
        h('hr', { className: 'wb-sep' }),
        h('h4', { className: 'wb-section-title' }, t('decisions.resolved') + ' (' + String(resolved.length) + ')'),
        resolved.length === 0
          ? h(EmptyState, { title: t('decisions.emptyResolved') })
          : h('ul', { className: 'wb-list' }, resolved.map((decision) => h('li', { key: decision.id, className: 'wb-list-row' },
              h('div', { className: 'wb-list-main' },
                h('span', { className: 'wb-list-title' }, decision.title || decision.id),
                h('span', { className: 'wb-list-sub' },
                  [
                    decision.sliceTitle || (decision.sliceId ? sliceTitles.get(decision.sliceId) : ''),
                    decision.decidedBy ? t('decisions.resolvedBy') + ': ' + decision.decidedBy : '',
                    formatTime(decision.decidedAt, lang),
                  ].filter(Boolean).join(' · ')),
              ),
              h(StatusBadge, { t, status: decision.status }),
            ))),
        dialog,
      )
    }

    /** Timeline view with category/role/stage filters and a refresh that appends newer events. */
    /**
     * 看板（MVP 清单：总览 + 看板 + 决策收件箱）。
     *
     * 列 = 切片生命周期，但**故意把 done 与 verified 分开**：
     * 设计 §7.2 的原始看板把 InReview/Verified/Done 混成「待验收/已验证」，
     * 而这个项目最容易被糊过去的一帧就是「交付方说完了」与「有人验过」的差别。
     * 所以这里给 6 列，其中「已交付未验收」与「已验收」是两个独立列 —— 后面那一列才是进度。
     *
     * WIP 不做强制限制（设计 §7.2 提到 WIP≤团队规模，但团队规模在本插件里没有数据源），
     * 只在超过 4 个「进行中」时给一行提示，不假装能拦。
     */
    function BoardTab(props) {
      const { t, norm, treeData, onSelectRow, runtime } = props
      const data = norm || {}
      const collected = collectTreeData(data.tree || [])
      const slices = collected.slices.length > 0 ? collected.slices : (treeData && treeData.slices) || []
      const COLUMNS = [
        { id: 'open', label: 'board.col.open', statuses: ['open', 'pending'], tone: 'neutral' },
        { id: 'in_progress', label: 'board.col.inProgress', statuses: ['in_progress', 'active', 'ongoing'], tone: 'accent' },
        { id: 'blocked', label: 'board.col.blocked', statuses: ['blocked', 'failed'], tone: 'bad' },
        { id: 'done', label: 'board.col.doneUnverified', statuses: ['done'], tone: 'warn' },
        { id: 'review', label: 'board.col.inReview', statuses: ['review'], tone: 'accent' },
        { id: 'verified', label: 'board.col.verified', statuses: ['verified'], tone: 'good' },
        { id: 'closed', label: 'board.col.closed', statuses: ['archived', 'cut'], tone: 'neutral' },
      ]
      const byColumn = new Map(COLUMNS.map((column) => [column.id, []]))
      const other = []
      for (const slice of slices) {
        const status = String((slice && slice.status) || '').toLowerCase()
        const column = COLUMNS.find((item) => item.statuses.includes(status))
        if (column) byColumn.get(column.id).push(slice)
        else other.push(slice)
      }
      const wipCount = byColumn.get('in_progress').length + byColumn.get('review').length
      const openSlice = (slice) => {
        if (onSelectRow) onSelectRow({ kind: 'slice', slice: slice, stageKey: slice.stageKey })
      }
      return h('div', { className: 'wb-stack' },
        wipCount > 4
          ? h('div', { className: 'wb-banner wb-banner-warn' },
              h('span', { className: 'wb-banner-grow' }, t('board.wipHint', { count: String(wipCount) })))
          : null,
        h('div', { className: 'wb-board', role: 'list' },
          COLUMNS.map((column) => {
            const rows = byColumn.get(column.id)
            return h('section', { key: column.id, className: 'wb-board-col', 'data-tone': column.tone, role: 'listitem' },
              h('header', { className: 'wb-board-col-head' },
                h('span', { className: 'wb-board-col-title' }, t(column.label)),
                h('span', { className: 'wb-board-col-count' }, String(rows.length)),
              ),
              rows.length === 0
                ? h('p', { className: 'wb-board-empty' }, t('board.colEmpty'))
                : h('ul', { className: 'wb-board-cards' },
                    rows.map((slice) => h('li', { key: slice.id || slice.key },
                      h('button', {
                        type: 'button', className: 'wb-board-card',
                        onClick: () => openSlice(slice),
                        title: slice.title || slice.key,
                      },
                        h('span', { className: 'wb-board-card-title' }, slice.title || slice.key || slice.id),
                        h('span', { className: 'wb-board-card-meta' },
                          String(slice.ownerRole || '—'),
                          slice.verifiedBy ? ' · ' + t('board.verifiedBy', { who: String(slice.verifiedBy) }) : '',
                        ),
                      ),
                    )),
                  ),
            )
          }),
        ),
        other.length > 0
          ? h('div', { className: 'wb-banner' },
              h('span', { className: 'wb-banner-grow' }, t('board.unknownStatus', { count: String(other.length) })))
          : null,
      )
    }

    // ADR-0009 §10 / §11：工程控制控制台（目标进度 / 对账异常 / 待决策 / 交付状态）。
    const CONTROL_AXIS_VALUES = {
      implementation: ['pending', 'active', 'complete', 'blocked'],
      verification: ['pending', 'passed', 'rejected'],
      integration: ['not_started', 'pr_open', 'merged', 'conflict'],
      release: ['not_released', 'deployed', 'release_verified', 'rolled_back'],
    }

    // Lead with exceptions even if a later axis has already advanced.
    function unitStatus(unit, t) {
      const state = unit.state || {}
      const values = [state.release, unit.effectiveVerification || state.verification, state.integration, state.implementation]
      const issues = ['rolled_back', 'stale', 'rejected', 'conflict', 'blocked'].filter((value) => values.includes(value))
      const status = issues[0] || ['release_verified', 'deployed', 'merged', 'pr_open', 'passed', 'complete', 'active', 'pending'].find((value) => values.includes(value))
      const label = status ? t('unit.' + status) : t('common.unknown')
      const tone = issues.length ? 'warn' : ['release_verified', 'passed', 'merged'].includes(status) ? 'success' : 'neutral'
      return h(Badge, { tone, title: issues.length ? issues.map((key) => t('unit.' + key)).join(' · ') : label },
        label + (issues.length > 1 ? ' +' + (issues.length - 1) : ''))
    }

    /** Bot 主对话打开异常时的恢复提示：未知只重查；确认失效才显式新建；创建中也绝不重复创建。 */
    function BotChatRecoveryNotice(props) {
      const { notice, loading, onRebuild, onRetry, onAbandon } = props || {}
      if (!notice) return null
      const missing = notice.status === 'rebuild-required'
      const pending = notice.status === 'provisioning'
      const stale = pending && notice.stale === true
      const name = notice.displayName || '这个 Bot'
      const text = missing
        ? '原会话已确认失效：' + name + '。未自动新建；项目里的旧会话条目会保留为归档，原 DSH 对话内容是否还在未确认。确认后才会新建一条主对话。'
        : pending
          ? stale
            ? name + ' 的主对话预留已超时，系统没有重复创建，也没有自动释放。'
            : name + ' 的主对话正在创建中，系统没有重复创建。请稍等片刻后重新检查。'
          : '暂时无法确认 ' + name + ' 的原会话是否还在。未新建会话；请确认 DSH 已连接后重新检查。'
      return h('div', { className: 'wb-banner', role: 'status', 'data-tone': missing || stale ? 'warn' : undefined, 'data-bot-chat-status': notice.status, 'data-provisioning-stale': stale ? 'true' : undefined },
        h('div', { className: 'wb-banner-grow wb-story' },
          h('span', { className: 'wb-story-title' }, text),
          pending ? h('span', null, stale
            ? '接下来：先重新检查；若仍是预留状态，请到 DSH 核对是否已生成未绑定的主对话。只有确认宿主没有创建会话，才能释放本次预留，再发起新尝试。原主会话（如有）不会被改动。'
            : '如果创建请求刚刚失败，旧记录仍保留；不要在状态未确认时连续新建。') : null,
        ),
        h('button', {
          type: 'button', className: 'wb-btn', 'data-size': 'sm', disabled: loading === true,
          onClick: missing ? onRebuild : onRetry,
        }, missing ? (props.rebuildLabel || '重建会话') : '重新检查'),
        stale && typeof onAbandon === 'function' ? h('button', {
          type: 'button', className: 'wb-btn', 'data-size': 'sm', disabled: loading === true,
          'data-bot-provisioning-abandon': notice.bindingId || '',
          onClick: onAbandon,
        }, '已确认未创建，释放预留') : null,
        h('details', { className: 'wb-error-details' },
          h('summary', null, '查看技术详情'),
          h('div', { className: 'wb-muted' }, '状态：' + String(notice.status) + ' · Bot：' + String(notice.botId || '—') + ' · 原绑定：' + String(notice.dshSessionId || '—') + ' · 预留：' + String(notice.bindingId || '—') + (notice.expiresAt ? ' · 核对时间：' + String(notice.expiresAt) : ''))),
      )
    }

    /** 当前项目 PM 的入口级提示：不要求用户理解 Bot ID / Session ID；下一步可执行。 */
    function PmEntryNotice(props) {
      const { notice, loading, onRetry, onRebuild, onAbandon, onOpenMembers } = props || {}
      if (!notice) return null
      if (notice.status === 'rebuild-required' || notice.status === 'unknown' || notice.status === 'provisioning') {
        return h(BotChatRecoveryNotice, { notice, loading, onRetry, onRebuild, onAbandon, rebuildLabel: '新建 PM 对话' })
      }
      const name = notice.displayName || '项目经理'
      const copy = notice.status === 'no-pm'
        ? {
            title: '这个项目还没有在任 PM',
            what: '项目已存在，但当前没有负责组织团队的 PM。',
            keep: '项目记录和已有对话不会被删除。',
            next: '请到「项目 → 成员与 PM 任职」任命一位可用成员；之后这里会出现与 PM 对话的入口。',
          }
        : notice.status === 'pm-unavailable'
          ? {
              title: '当前 PM「' + name + '」现在不能对话',
              what: notice.reason === 'pm-disabled' ? '这位 PM 已被停用。' : '这位 PM 已不在项目成员中，或成员资料暂时不可用。',
              keep: '项目记录和已有对话不会被删除。',
              next: '到「项目 → 成员与 PM 任职」核对成员状态，并重新任命一位可用 PM。',
            }
          : notice.status === 'conflict'
            ? {
                title: 'PM 的任职或主对话有冲突，系统没有继续',
                what: notice.reason === 'multiple-active-pm' ? '发现不止一位在任 PM，无法判断该找谁。' : '同一位 PM 同时对应多个主对话，无法判断该继续哪一个。',
                keep: '没有新建、改写或删除任何会话；原有记录仍在。',
                next: '先到成员页核对唯一在任 PM；若任职正确，请运行对账确认唯一主对话后再试。',
              }
            : notice.status === 'changed'
              ? {
                  title: '当前 PM 或对话状态刚刚发生变化',
                  what: '刚才页面上的状态已经过期。',
                  keep: '没有新建或改动任何会话。',
                  next: '重新检查当前 PM 后再打开。',
                }
              : {
                  title: '暂时读不到当前 PM 的状态',
                  what: '没有读到完整的 PM 任职或主对话信息。',
                  keep: '没有新建或改动任何会话；已有项目记录仍在。',
                  next: '检查 DSH 连接后重试；若仍失败，请稍后再试并查看技术详情。',
                }
      const needsMembers = notice.status === 'no-pm' || notice.status === 'pm-unavailable' || notice.status === 'conflict' || notice.reason === 'pm-not-member'
      const canRetry = notice.status === 'invalid-read' || notice.status === 'changed' || notice.status === 'conflict'
      return h('div', {
        className: 'wb-banner', role: 'status', 'data-tone': needsMembers ? 'warn' : undefined,
        'data-pm-entry-status': String(notice.status || 'invalid-read'),
      },
        h('div', { className: 'wb-banner-grow wb-story' },
          h('strong', { className: 'wb-story-title' }, copy.title),
          h('span', null, '发生了什么：' + copy.what),
          h('span', null, '已有内容：' + copy.keep),
          h('span', null, '下一步：' + copy.next),
        ),
        needsMembers && onOpenMembers
          ? h('button', { type: 'button', className: 'wb-btn', 'data-size': 'sm', disabled: loading === true, onClick: onOpenMembers }, '查看项目成员')
          : null,
        canRetry && onRetry
          ? h('button', { type: 'button', className: 'wb-btn', 'data-size': 'sm', disabled: loading === true, onClick: onRetry }, '重新检查')
          : null,
      )
    }

    /** 默认页的四类状态：不打开技术页也能看见“需要我处理 / 执行中 / 待验收 / 已完成”。 */
    function ProjectPulse(props) {
      const { pulse, onNavigate } = props || {}
      if (!pulse) return null
      const columns = [
        { id: 'attention', label: '需要我处理' },
        { id: 'running', label: '执行中' },
        { id: 'review', label: '待验收' },
        { id: 'done', label: '已完成' },
      ]
      return h('section', { className: 'wb-pulse', 'aria-label': '项目进展', 'data-project-pulse': 'true' },
        columns.map((column) => {
          const items = pulse.buckets && Array.isArray(pulse.buckets[column.id]) ? pulse.buckets[column.id] : []
          return h('div', { key: column.id, className: 'wb-pulse-col', 'data-pulse-column': column.id },
            h('div', { className: 'wb-pulse-head' },
              h('h4', { className: 'wb-pulse-title' }, column.label),
              h('span', { className: 'wb-pulse-count', 'aria-label': column.label + ' ' + String(items.length) + ' 项' }, String(items.length))),
            items.length === 0
              ? h('p', { className: 'wb-pulse-empty' }, '暂无')
              : h('ul', { className: 'wb-pulse-list' }, items.map((item) => h('li', { key: item.id },
                  h('button', {
                    type: 'button', className: 'wb-pulse-item', 'data-pulse-kind': item.kind || '',
                    onClick: () => onNavigate && onNavigate(item.page),
                  },
                    h('span', { className: 'wb-pulse-item-title' }, item.title),
                    item.detail ? h('span', { className: 'wb-pulse-item-detail' }, item.detail) : null,
                    h('span', { className: 'wb-pulse-item-action' }, item.actionLabel || '查看', ' ›'),
                  ),
                ))),
          )
        }),
      )
    }

    /**
     * 默认入口「消息」：先给出当前项目与当前 PM，再让用户直接开始/继续对话。
     * 同一屏展示四类项目进展；其他 Bot 仍可继续各自的主对话。首次加载只定位，不自动发消息。
     */
    function MessagesTab(props) {
      const {
        t, actions, hub, root, workspaceId, project, norm, refreshToken, pmReload,
        onOpenSettings, onNavigate, onEnterPM, pmBusy,
      } = props
      const [data, setData] = React.useState(null)
      const [loading, setLoading] = React.useState(false)
      const [failure, setFailure] = React.useState(null)
      const [notice, setNotice] = React.useState(null)
      const mounted = React.useRef(true)
      React.useEffect(() => () => { mounted.current = false }, [])
      const load = React.useCallback(async () => {
        if (!root) return
        setLoading(true); setFailure(null)
        try {
          const res = await actions.loadControlRoom(root)
          if (mounted.current) setData(res || null)
        } catch (error) { if (mounted.current) setFailure(error) } finally { if (mounted.current) setLoading(false) }
      }, [root, actions])
      React.useEffect(() => { load() }, [load, refreshToken, pmReload])
      const entries = messageDirectory(data, norm, project && project.projectId)
      const pmResolved = projectPmState(data, norm)
      const otherEntries = entries.filter((row) => !row.isPm)
      const pulse = projectPulse(data, norm)
      const projectName = projectDisplayName(project) || (norm && norm.project && norm.project.name) || '当前项目'
      const pendingProvisioning = Array.isArray(data && data.pendingBotProvisioning) ? data.pendingBotProvisioning : []
      const pmPending = pmResolved.ok ? pendingProvisioning.find((item) => item && item.botId === pmResolved.botId) : null
      const otherPending = pendingProvisioning.filter((item) => item && (!pmResolved.ok || item.botId !== pmResolved.botId))
      const busy = loading || pmBusy === true
      const openPm = async () => {
        if (busy || typeof onEnterPM !== 'function') return
        const result = await onEnterPM()
        if (result && result.status === 'opened' && mounted.current) await load()
      }
      const openChat = async (bot) => {
        setNotice(null); setLoading(true); setFailure(null)
        try {
          const result = await actions.openBotChat({ root, workspaceId, botId: bot.id })
          if (result && (result.status === 'rebuild-required' || result.status === 'unknown' || result.status === 'provisioning')) {
            setNotice({
              status: result.status, botId: bot.id, displayName: bot.displayName, dshSessionId: result.dshSessionId || '',
              bindingId: result.bindingId || '', stale: result.stale === true, expiresAt: result.expiresAt || '',
            })
          }
          if (result && result.status === 'opened' && hub) hub.refreshSnapshot(root, true)
          return result
        } catch (error) { setFailure(error) } finally { setLoading(false) }
      }
      const rebuild = async (item) => {
        if (!item || item.status !== 'rebuild-required' || !item.dshSessionId) return
        setLoading(true); setFailure(null)
        try {
          const result = await actions.openBotChat({ root, workspaceId, botId: item.botId, rebuild: true, expectedDshSessionId: item.dshSessionId })
          if (result && result.status === 'opened') setNotice(null)
          else if (result) setNotice({
            ...item, status: result.status || item.status, bindingId: result.bindingId || item.bindingId || '',
            stale: result.stale === true, expiresAt: result.expiresAt || '',
          })
          if (hub) hub.refreshSnapshot(root, true)
        } catch (error) { setFailure(error) } finally { setLoading(false) }
      }
      const abandonProvisioning = async (item) => {
        const reservationId = item && (item.bindingId || item.id)
        if (!item || item.status !== 'provisioning' || item.stale !== true || !reservationId || busy) return
        if (typeof window !== 'undefined' && typeof window.confirm === 'function'
          && !window.confirm('请先确认已在 DSH 核对过：宿主没有为这次预留创建会话。\n释放后再次创建会是一个新尝试；如果宿主其实已经创建，请不要确认释放，改为联系管理员对账。')) return
        setLoading(true); setFailure(null); setNotice(null)
        try {
          await actions.controlAction({
            root, action: 'abandon-bot-provisioning', botId: item.botId,
            expectedBindingId: reservationId, confirmedNotCreated: true, reason: 'panel-owner-confirmed-host-not-created',
          })
          if (mounted.current) await load()
          if (hub) hub.refreshSnapshot(root, true)
        } catch (error) { if (mounted.current) setFailure(error) } finally { if (mounted.current) setLoading(false) }
      }

      const heroText = pmResolved.ok
        ? (pmResolved.hasSession ? '继续和项目 PM 对话' : '开始和项目 PM 对话')
        : ''
      const hero = pmResolved.ok
        ? h('section', {
            className: 'wb-pm-home', 'data-message-bot': pmResolved.botId, 'data-pm': 'true',
            'data-session-state': pmResolved.sessionState, 'data-current-project': root || '',
          },
            h('p', { className: 'wb-pm-context' }, '当前项目：' + projectName + ' · 当前 PM：' + pmResolved.displayName),
            h('h2', { className: 'wb-pm-home-title' }, heroText),
            h('p', { className: 'wb-pm-home-desc' }, '直接说说你想完成什么。PM 会理解需求、组织团队，并在需要你决定时来问你。'),
            h('div', { className: 'wb-pm-home-actions' },
              h('button', {
                type: 'button', className: 'wb-btn', 'data-variant': 'primary', 'data-size': 'lg',
                'data-pm-entry': 'messages-hero', disabled: busy, onClick: openPm,
              }, busy ? h(Spinner) : null, busy ? '正在打开 PM 对话…' : heroText),
              h('button', { type: 'button', className: 'wb-btn', onClick: () => onOpenSettings(pmResolved.botId) }, '查看 PM 设置'),
            ),
            h('details', { className: 'wb-error-details wb-pm-tech' },
              h('summary', null, '查看当前对话信息'),
              h('div', { className: 'wb-muted' }, 'PM：' + pmResolved.displayName + ' · 标识：' + pmResolved.botId + ' · 主对话：' + (pmResolved.dshSessionId || '尚未开始'))),
          )
        : null

      return h('div', { className: 'wb-stack wb-work', 'data-page': 'messages' },
        h('div', { className: 'wb-row' },
          h('h4', null, t('messages.title')),
          loading && data ? h(Spinner) : null,
          h('button', { type: 'button', className: 'wb-btn', 'data-size': 'sm', onClick: load, disabled: loading }, t('common.refresh'))),
        h('div', { className: 'wb-muted' }, '先看当前 PM 和项目进展；每个 Bot 只有一条主对话，执行会话不会出现在这里。'),
        failure ? h(ErrorBanner, { t, error: failure, title: '读取当前项目状态失败', onRetry: load }) : null,
        loading && !data ? h(LoadingRow, { label: t('messages.opening') }) : null,
        data && !pmResolved.ok
          ? h(PmEntryNotice, {
              notice: pmResolved, loading: busy, onRetry: load,
              onOpenMembers: () => onNavigate && onNavigate('members'),
            })
          : null,
        pmPending ? h(BotChatRecoveryNotice, {
          notice: Object.assign({}, pmPending, { bindingId: pmPending.bindingId || pmPending.id, displayName: (pmResolved.ok && pmResolved.displayName) || '项目经理' }),
          loading: busy, onRetry: load, onAbandon: () => abandonProvisioning(pmPending),
        }) : null,
        hero,
        data ? h('section', { className: 'wb-pulse-section' },
          h('div', { className: 'wb-pulse-intro' },
            h('h4', null, '项目进展'),
            h('span', { className: 'wb-muted' }, '需要你处理的、正在跑的、等待验收的和已经验收的，都在这里。')),
          h(ProjectPulse, { pulse, onNavigate }),
        ) : null,
        otherEntries.length > 0 ? h('section', null,
          h('h5', { className: 'wb-section-title' }, '其他 Bot'),
          otherPending.map((item) => {
            const bot = otherEntries.find((row) => row.id === item.botId)
            return h(BotChatRecoveryNotice, {
              key: 'pending:' + item.id, notice: Object.assign({}, item, { bindingId: item.bindingId || item.id, displayName: bot ? bot.displayName : '这个 Bot' }),
              loading: busy, onRetry: load, onAbandon: () => abandonProvisioning(item),
            })
          }),
          notice ? h(BotChatRecoveryNotice, {
            notice, loading, onRebuild: () => rebuild(notice), onRetry: () => openChat({ id: notice.botId, displayName: notice.displayName }),
            onAbandon: () => abandonProvisioning(notice),
          }) : null,
          otherEntries.map((bot) => h('div', {
            key: bot.id, className: 'wb-list-row', 'data-message-bot': bot.id, 'data-pm': 'false',
            'data-session-state': bot.sessionState,
          },
            h('div', { className: 'wb-list-main' },
              h('span', { className: 'wb-list-title' }, bot.displayName + (bot.status === 'disabled' ? '（已停用）' : '')),
              h('span', { className: 'wb-list-sub wb-muted' },
                (bot.source === 'global' ? '共享模板 · 仅本项目可用' : '仅本项目可见') + ' · '
                + (bot.sessionState === 'bound' ? '已有主对话' : bot.sessionState === 'conflict' ? '主对话绑定需要核对' : '尚未开始对话')),
            ),
            h('button', { type: 'button', className: 'wb-btn', 'data-size': 'sm', disabled: busy || bot.status === 'disabled',
              onClick: () => openChat(bot) }, bot.sessionState === 'unbound' ? '开始对话' : '继续对话'),
            h('button', { type: 'button', className: 'wb-btn', 'data-size': 'sm', 'data-variant': 'ghost',
              onClick: () => onOpenSettings(bot.id) }, '设置'),
          )),
        ) : null,
        h('div', { className: 'wb-row' },
          onNavigate ? h('button', { type: 'button', className: 'wb-btn', 'data-size': 'sm', onClick: () => onNavigate('channels') }, t('tabs.channels')) : null,
          onNavigate ? h('button', { type: 'button', className: 'wb-btn', 'data-size': 'sm', onClick: () => onNavigate('sessions') }, t('tabs.sessions')) : null),
      )
    }

    /** I3 Bot 设置表单：先展示用户能理解的角色、模型、权限与共享范围；底层字段留在高级设置，保存能力不变。 */
    function BotSettingsForm(props) {
      const { t, bot, loading, onCancel, onSave, onImpact } = props
      const [draft, setDraft] = React.useState(() => botSettingsDraft(bot))
      const [error, setError] = React.useState(null)
      React.useEffect(() => { setDraft(botSettingsDraft(bot)); setError(null) }, [bot && bot.id])
      const setField = (key, value) => setDraft((previous) => Object.assign({}, previous, { [key]: value }))
      const submit = () => {
        const built = buildBotSettingsProfile(draft)
        if (!built.ok) { setError(built.error); return }
        setError(null)
        onSave(bot.id, built.profile)
      }
      const field = (label, key, placeholder, kind) => h('label', { className: 'wb-filter' },
        h('span', null, label),
        kind === 'textarea'
          ? h('textarea', { className: 'wb-textarea', value: draft[key] || '', placeholder: placeholder || '', rows: kind === 'textarea' ? 3 : undefined, onChange: (e) => setField(key, e.target.value) })
          : h('input', { className: 'wb-input', value: draft[key] || '', placeholder: placeholder || '', onChange: (e) => setField(key, e.target.value) }),
      )
      const roleLabel = (Array.isArray(bot.appointments) && bot.appointments.includes('PM')) ? '项目 PM（组织团队与交付）' : '项目成员'
      const scopeLabel = bot.projectMember === false
        ? '模板尚未加入本项目'
        : (bot.source === 'global' || bot.source === 'global-template')
          ? '来自共享模板；会话和项目记忆仍只属于本项目'
          : '仅本项目可见'
      const riskLabel = draft.maxRisk === 'quick' ? '快速、低风险' : draft.maxRisk === 'strict' ? '严格' : '标准'
      const toolText = String(draft.tools || '*').trim() === '*' ? '全部工具' : '仅允许指定工具（' + String(draft.tools || '') + '）'
      const denyText = String(draft.deniedTools || '').trim() ? '；明确禁止 ' + String(draft.deniedTools).trim() : ''
      return h('section', { className: 'wb-card', 'data-bot-settings': bot.id },
        h('div', { className: 'wb-card-head' }, h('h3', { className: 'wb-card-title' }, 'Bot 设置 · ' + (bot.displayName || bot.id)), h('span', { className: 'wb-muted' }, bot.id)),
        h('div', { className: 'wb-muted' }, '身份 ID 不可改；模型与角色改动在下一个安全边界生效，停用/撤权立即生效。当前配置版本 v' + String(bot.configVersion || 1)),
        h('dl', { className: 'wb-kv wb-settings-summary' },
          h('dt', null, '项目角色'), h('dd', null, roleLabel),
          h('dt', null, '模型'), h('dd', null, draft.model ? [draft.provider, draft.model].filter(Boolean).join(' / ') : '使用默认模型'),
          h('dt', null, '权限'), h('dd', null, '风险上限：' + riskLabel + ' · 工具范围：' + toolText + denyText),
          h('dt', null, '共享范围'), h('dd', null, scopeLabel),
        ),
        h('div', { className: 'wb-row' },
          h('label', { className: 'wb-filter' }, h('span', null, '显示名称'), h('input', { className: 'wb-input', value: draft.displayName, onChange: (e) => setField('displayName', e.target.value) })),
          h('label', { className: 'wb-filter' }, h('span', null, '状态'),
            h('select', { className: 'wb-select', value: draft.status, onChange: (e) => setField('status', e.target.value) }, h('option', { value: 'active' }, '启用'), h('option', { value: 'disabled' }, '停用'))),
        ),
        field('角色说明（这个 Bot 应如何工作）', 'rolePrompt', '例如：先给结论，改动前核对范围…', 'textarea'),
        h('div', { className: 'wb-row' },
          field('模型服务商（可留空沿用默认）', 'provider', '留空使用默认配置'),
          field('模型名称（可留空沿用默认）', 'model', '与模型服务商成对填写'),
        ),
        h('details', { className: 'wb-fold', 'data-bot-advanced': 'true' },
          h('summary', null, '高级设置 · 工具权限、任务类型与推理强度'),
          h('div', { className: 'wb-row' }, field('推理强度', 'reasoningEffort', '可选')),
          h('div', { className: 'wb-row' },
            field('能力领域（domain）', 'domain', 'general'),
            field('任务类型（taskTypes，逗号分隔）', 'taskTypes', 'implement, qa'),
            field('最高风险（maxRisk）', 'maxRisk', 'quick / standard / strict'),
          ),
          h('div', { className: 'wb-row' },
            field('允许工具（tools，逗号分隔，支持 *）', 'tools', '*'),
            field('明确禁止工具（deniedTools，逗号分隔，优先）', 'deniedTools', 'bash, terminal_*'),
          ),
          h('div', { className: 'wb-muted' }, '这些是底层执行约束；上面的权限摘要会随修改更新，保存后仍写入同一份 Bot 配置。'),
        ),
        error ? h('div', { className: 'wb-banner', role: 'alert' }, h('span', { className: 'wb-banner-grow' }, error)) : null,
        h('div', { className: 'wb-row' },
          h('button', { type: 'button', className: 'wb-btn', 'data-size': 'sm', disabled: loading, onClick: submit }, '保存设置'),
          h('button', { type: 'button', className: 'wb-btn', 'data-size': 'sm', disabled: loading, onClick: () => onImpact && onImpact(bot.id) }, '查看停用影响'),
          h('button', { type: 'button', className: 'wb-btn', 'data-size': 'sm', 'data-variant': 'ghost', onClick: onCancel }, t('common.cancel')),
        ),
      )
    }

    /** Only the owner returned by the dispatch response is shown here — never a locally predicted winner. */
    function DispatchOutcome(props) {
      const outcome = props && props.outcome
      if (!outcome) return null
      return h('div', {
        className: 'wb-banner', role: 'status',
        'data-dispatch-owner': outcome.botId || 'unknown', 'data-tone': outcome.tone || undefined,
      }, h('span', { className: 'wb-banner-grow' }, outcome.text))
    }

    /**
     * I2 统一派单表单。auto 由项目成员中确定性匹配；direct 只能提交所选成员，后端拒绝时不会换人。
     * 用户不再填写 DSH Session ID；真实执行会话由宿主创建后回填到 Run。
     */
    function DispatchForm(props) {
      const { loading, act, units = [], bots = [], workItems = [], schedulerMode = 'unified', failure, t, failedDispatches = [] } = props
      const [unitId, setUnitId] = React.useState('')
      const [workItemId, setWorkItemId] = React.useState('')
      const [mode, setMode] = React.useState('auto')
      const [targetBotId, setTargetBotId] = React.useState('')
      const [risk, setRisk] = React.useState('standard')
      const [outcome, setOutcome] = React.useState(null)
      const [notice, setNotice] = React.useState(null)
      const [attempt, setAttempt] = React.useState(null)
      const inFlight = React.useRef(false)
      const selectedWork = workItems.find((item) => item && item.id === workItemId)
      const members = bots.filter((bot) => bot && (bot.projectMember !== false))
      const visibleOutcome = outcome && outcome.workItemId === workItemId ? outcome : null
      const failedForItem = (Array.isArray(failedDispatches) ? failedDispatches : []).find((item) => item && item.status === 'failed' && item.workItemId === workItemId) || null
      const signature = [unitId, workItemId, mode, targetBotId, risk].join('|')
      const previousAttemptKey = attempt && attempt.signature === signature ? attempt.requestKey : (failedForItem ? failedForItem.requestKey : null)
      const clear = () => { setOutcome(null); setNotice(null); setAttempt(null) }
      const submit = async () => {
        if (loading || inFlight.current) return
        setNotice(null)
        if (schedulerMode !== 'unified') {
          setNotice('当前项目仍是旧调度模式。请由项目负责人在「交付 → 目标与交付」里先启用统一调度；不会同时走两条派单路径。')
          return
        }
        if (mode === 'direct' && !targetBotId) {
          setNotice('指定成员派单必须先选择一位项目成员；不会改成自动匹配。')
          return
        }
        // 同一 attempt 的双击/重定位复用 requestKey；失败后的再次显式提交才生成新 attempt 并关联旧失败。
        const next = attempt && attempt.signature === signature && !failure
          ? attempt
          : Object.assign({ signature }, newDispatchAttempt({
              deliveryUnitId: unitId, workItemId, workItem: selectedWork, mode, targetBotId, risk,
            }, previousAttemptKey))
        if (next !== attempt) setAttempt(next)
        inFlight.current = true
        try {
          const result = await submitUnifiedDispatch(act, {
            deliveryUnitId: unitId, workItemId, workItem: selectedWork, mode, targetBotId, risk, bots,
            requestKey: next.requestKey, retryOf: next.retryOf,
          })
          if (result) { setOutcome(result); setNotice(null) }
        } finally { inFlight.current = false }
      }
      const disabled = loading || !unitId || !workItemId || (mode === 'direct' && !targetBotId)
      const failedStory = failedForItem ? errorStory({ code: failedForItem.errorCode || 'SPAWN_FAILED', message: failedForItem.errorMessage || '' }) : null
      return h('details', { className: 'wb-fold', 'data-dispatch-advanced': 'true' },
        h('summary', null, '手动派单（高级）'),
        h('div', { className: 'wb-muted' }, '日常只需要在消息页告诉 PM 要做什么。这里保留手动派单，供需要指定交付单元、风险或执行成员时使用。'),
        h('div', { className: 'wb-row' },
          h('select', { className: 'wb-select', value: unitId, 'aria-label': '交付单元', onChange: (e) => { setUnitId(e.target.value); clear() } },
            [{ value: '', label: '选择交付单元' }].concat(units.map((u) => ({ value: u.id, label: u.title || u.id }))).map((o) => h('option', { key: o.value, value: o.value }, o.label))),
          h('select', { className: 'wb-select', value: workItemId, 'aria-label': '工作项', onChange: (e) => { setWorkItemId(e.target.value); clear() } },
            [{ value: '', label: '选择工作项' }].concat(workItems.map((w) => ({ value: w.id, label: w.title || w.id }))).map((o) => h('option', { key: o.value, value: o.value }, o.label))),
          h('button', {
            type: 'button', className: 'wb-btn', 'data-size': 'sm', disabled, onClick: submit,
            'data-dispatch-attempt': attempt ? attempt.requestKey : '',
          }, (failure || failedForItem) ? (mode === 'direct' ? '再次尝试指定派单（新尝试）' : '再次尝试派单（新尝试）') : (mode === 'direct' ? '指定派单' : '按匹配规则派单'))),
        h('div', { className: 'wb-muted', 'data-dispatch-mode': mode },
          '当前设置：' + (risk === 'quick' ? '快速' : risk === 'strict' ? '严格' : '标准') + '风险 · ' + (mode === 'direct' ? '指定成员' : '自动匹配') + '（以下高级选项可调整）'),
        h('details', { className: 'wb-fold', 'data-dispatch-options': 'true' },
          h('summary', null, '高级选项 · 指定 Bot、风险等级'),
          h('div', { className: 'wb-row' },
            h('select', { className: 'wb-select', value: mode, 'aria-label': '匹配方式', onChange: (e) => { setMode(e.target.value); setTargetBotId(''); clear() } },
              h('option', { value: 'auto' }, '自动匹配'),
              h('option', { value: 'direct' }, '指定成员')),
            h('select', { className: 'wb-select', value: risk, 'aria-label': '风险档位', onChange: (e) => { setRisk(e.target.value); clear() } },
              [['quick', '快速（quick）'], ['standard', '标准（standard）'], ['strict', '严格（strict）']].map(([value, label]) => h('option', { key: value, value }, label))),
            mode === 'direct' ? h('select', { className: 'wb-select', value: targetBotId, 'aria-label': '指定执行 Bot', onChange: (e) => { setTargetBotId(e.target.value); clear() } },
              [{ value: '', label: '选择指定成员' }].concat(members.map((b) => ({ value: b.id, label: (b.displayName || b.id) + (b.status === 'disabled' ? '（已停用）' : '') }))).map((o) => h('option', { key: o.value, value: o.value }, o.label))) : null,
          ),
          h('div', { className: 'wb-muted' },
            mode === 'direct'
              ? '只由所选项目成员执行；能力、风险或可用性不合格时会明确拒绝，不会改派。'
              : '提交后由项目成员按能力、风险和可用性匹配；实际负责人以提交结果为准。没有合适成员时会明确拒绝，不会改成指定其他人。'),
          h('div', { className: 'wb-muted' }, '执行会话由宿主为本次任务单独创建。标准或严格风险需要已验证的工作树；未满足条件时不会启动。'),
        ),
        notice ? h('div', { className: 'wb-banner', role: 'status' }, h('span', { className: 'wb-banner-grow' }, notice)) : null,
        failedForItem && !failure ? h('div', { className: 'wb-banner', role: 'status', 'data-prev-dispatch-failed': failedForItem.requestKey || '' },
          h('div', { className: 'wb-banner-grow wb-story' },
            h('strong', { className: 'wb-story-title' }, '上次派单失败：' + (failedStory ? failedStory.title : '任务没有启动成功')),
            h('span', null, '已有内容：' + (failedStory ? failedStory.keep : '失败记录已保留。')),
            h('span', null, '下一步：' + (failedStory ? failedStory.next : '核对原因后再次尝试。') + ' 再次点击派单会记为一次新尝试，不会覆盖旧记录。'),
          )) : null,
        failure ? h('details', { className: 'wb-error-details', 'data-dispatch-failure': 'true', open: true },
          h('summary', null, '本次派单没有完成 · 查看原因与技术详情'),
          h(ErrorBanner, { t: t || ((key) => key), error: failure, title: '派单没有完成' }),
          h('p', { className: 'wb-muted' }, '这次失败会保留为历史。核对原因后再次点击派单，会记为一次新尝试；同一次尝试的重复点击不会重复启动。'),
        ) : null,
        h(DispatchOutcome, { outcome: visibleOutcome }),
      )
    }

    function ControlTab(props) {
      const {
        t, actions, hub, root, workspaceId, page = 'control', refreshToken, focusBotId,
        onEnterPM, pmBusy, onPmChanged,
      } = props
      const [data, setData] = React.useState(null)
      const [loading, setLoading] = React.useState(false)
      const [failure, setFailure] = React.useState(null)
      const [failureTitle, setFailureTitle] = React.useState('操作没有完成')
      const [editingBotId, setEditingBotId] = React.useState(focusBotId || '')
      const [impactNotice, setImpactNotice] = React.useState(null)
      const [botId, setBotId] = React.useState('')
      const [botDomain, setBotDomain] = React.useState('general')
      const [botTaskType, setBotTaskType] = React.useState('implement')
      const [botRisk, setBotRisk] = React.useState('standard')
      const [botGlobal, setBotGlobal] = React.useState(false)
      const [wtUnit, setWtUnit] = React.useState('')
      const [wtPath, setWtPath] = React.useState('')
      const [wtBranch, setWtBranch] = React.useState('')
      const [wtBaseline, setWtBaseline] = React.useState('')
      const [wtGranted, setWtGranted] = React.useState('')
      const [unitTitle, setUnitTitle] = React.useState('')
      const [unitGoal, setUnitGoal] = React.useState('')
      const [advanceDraft, setAdvanceDraft] = React.useState({})
      const [factsDraft, setFactsDraft] = React.useState({})
      const [goalTitle, setGoalTitle] = React.useState('')
      const [workTitle, setWorkTitle] = React.useState('')
      const [workUnit, setWorkUnit] = React.useState('')
      const [workType, setWorkType] = React.useState('implement')
      const [botChatNotice, setBotChatNotice] = React.useState(null)
      const [dispatchRecheck, setDispatchRecheck] = React.useState({})
      const [worktreeNotice, setWorktreeNotice] = React.useState(null)
      const [channelName, setChannelName] = React.useState('')
      const [channelKind, setChannelKind] = React.useState('group')
      const [activeChannel, setActiveChannel] = React.useState('')
      const [messages, setMessages] = React.useState([])
      const [messageText, setMessageText] = React.useState('')
      const [replyTo, setReplyTo] = React.useState('')
      const [reads, setReads] = React.useState([])
      const [mentionBotId, setMentionBotId] = React.useState('')
      const [memberBotId, setMemberBotId] = React.useState('')
      const [scheduleName, setScheduleName] = React.useState('')
      const [scheduleBot, setScheduleBot] = React.useState('')
      const [scheduleChannel, setScheduleChannel] = React.useState('')
      const [schedulePrompt, setSchedulePrompt] = React.useState('')
      const [scheduleKind, setScheduleKind] = React.useState('once')
      const [scheduleWhen, setScheduleWhen] = React.useState('')

      const load = React.useCallback(async () => {
        if (!root) return
        setLoading(true); setFailure(null); setFailureTitle('读取项目状态失败')
        try {
          const res = await actions.loadControlRoom(root)
          setData(res || null)
        } catch (error) { setFailure(error); setFailureTitle('读取项目状态失败') } finally { setLoading(false) }
      }, [root, actions])
      React.useEffect(() => { load() }, [load, refreshToken])

      const actionTitle = (action) => ({
        dispatch: '派单没有完成',
        'bind-worktree': '工作树没有绑定成功',
        advance: '交付状态没有更新',
        'appoint-pm': 'PM 任职没有更改',
        'update-bot': 'Bot 设置没有保存',
        'register-bot': 'Bot 没有注册成功',
        'register-global-bot': '共享 Bot 模板没有注册成功',
        'join-bot-from-template': 'Bot 没有加入项目',
        'recover-orphan-workspace': '工作树占用没有释放',
        'abandon-bot-provisioning': '预留没有释放',
      }[action] || '操作没有完成')
      const act = async (payload) => {
        setLoading(true); setFailure(null); setFailureTitle(actionTitle(payload && payload.action))
        try {
          const result = await actions.controlAction(Object.assign({ root }, payload))
          setFailure(null)
          await load()
          if (hub && root) hub.refreshSnapshot(root, true)
          if (payload && payload.action === 'appoint-pm' && result && result.ok && typeof onPmChanged === 'function') onPmChanged()
          return result || { ok: true }
        } catch (error) { setFailure(error); setFailureTitle(actionTitle(payload && payload.action)) } finally { setLoading(false) }
      }
      const saveBotSettings = async (id, profile) => {
        const result = await act({ action: 'update-bot', botId: id, profile })
        if (result && result.ok) { setEditingBotId(''); setImpactNotice(null) }
        return result
      }
      const checkBotImpact = async (id) => {
        const result = await act({ action: 'bot-disable-impact', botId: id })
        if (result && result.impact) setImpactNotice(result.impact)
        return result
      }
      const draftOf = (unitId) => advanceDraft[unitId] || { axis: 'implementation', to: 'active' }
      const setDraft = (unitId, patch) => setAdvanceDraft(Object.assign({}, advanceDraft, { [unitId]: Object.assign({}, draftOf(unitId), patch) }))
      const applyBotChatResult = (result, bot) => {
        if (!result || result.status === 'opened') { setBotChatNotice(null); return }
        if (result.status === 'rebuild-required' || result.status === 'unknown' || result.status === 'provisioning') {
          setBotChatNotice({
            status: result.status, botId: bot.id, displayName: bot.displayName || bot.id,
            dshSessionId: result.dshSessionId || '', bindingId: result.bindingId || '',
            stale: result.stale === true, expiresAt: result.expiresAt || '',
          })
          return
        }
        setBotChatNotice(null)
      }
      const openChat = async (bot) => {
        // 当前 PM 的“打开对话”也走统一主会话入口，不在这里另开一条路径。
        if (Array.isArray(bot.appointments) && bot.appointments.includes('PM') && typeof onEnterPM === 'function') {
          setBotChatNotice(null)
          return onEnterPM()
        }
        setBotChatNotice(null); setLoading(true); setFailure(null); setFailureTitle('对话没有打开')
        try {
          const result = await actions.openBotChat({ root, workspaceId, botId: bot.id })
          applyBotChatResult(result, bot)
          return result
        } catch (error) {
          setBotChatNotice(null)
          setFailure(error); setFailureTitle('对话没有打开')
        } finally { setLoading(false) }
      }
      const rebuildChat = async (notice) => {
        if (!notice || notice.status !== 'rebuild-required' || !notice.dshSessionId) return
        setLoading(true); setFailure(null); setFailureTitle('对话没有打开')
        try {
          const result = await actions.openBotChat({
            root, workspaceId, botId: notice.botId, rebuild: true,
            expectedDshSessionId: notice.dshSessionId,
          })
          applyBotChatResult(result, { id: notice.botId, displayName: notice.displayName })
          return result
        } catch (error) { setFailure(error); setFailureTitle('对话没有打开') } finally { setLoading(false) }
      }
      const abandonChatProvisioning = async (notice) => {
        const reservationId = notice && (notice.bindingId || notice.id)
        if (!notice || notice.status !== 'provisioning' || notice.stale !== true || !reservationId || loading) return
        if (typeof window !== 'undefined' && typeof window.confirm === 'function'
          && !window.confirm('请先确认已在 DSH 核对过：宿主没有为这次预留创建会话。\n释放后再次创建会是一个新尝试；如果宿主其实已经创建，请不要确认释放，改为联系管理员对账。')) return
        setLoading(true); setFailure(null); setFailureTitle('释放预留没有完成'); setBotChatNotice(null)
        try {
          await actions.controlAction({
            root, action: 'abandon-bot-provisioning', botId: notice.botId,
            expectedBindingId: reservationId, confirmedNotCreated: true, reason: 'panel-owner-confirmed-host-not-created',
          })
          await load()
          if (hub && root) hub.refreshSnapshot(root, true)
        } catch (error) { setFailure(error); setFailureTitle('释放预留没有完成') } finally { setLoading(false) }
      }
      const requestId = React.useRef(0)
      const historyRef = React.useRef(null)
      React.useEffect(() => {
        const history = historyRef.current
        if (history) history.scrollTop = history.scrollHeight
      }, [page, activeChannel, messages.length])
      const loadMessages = async (channelId) => {
        const id = ++requestId.current
        if (!channelId) { setMessages([]); setReads([]); setReplyTo(''); return }
        try {
          const res = await actions.controlAction({ root, action: 'list-messages', channelId })
          if (id !== requestId.current) return
          setMessages(res && Array.isArray(res.messages) ? res.messages : [])
          try {
            await actions.controlAction({ root, action: 'mark-read', channelId, memberType: 'human', memberId: 'panel' })
            const rd = await actions.controlAction({ root, action: 'list-reads', channelId })
            if (id !== requestId.current) return
            setReads(rd && Array.isArray(rd.reads) ? rd.reads : [])
          } catch { /* 已读失败不影响消息展示 */ }
        } catch (error) { if (id === requestId.current) setFailure(error) }
      }
      const switchChannel = (id) => {
        if (id !== activeChannel) {
          setActiveChannel(id); setMessages([]); setReads([]); setReplyTo(''); setMentionBotId(''); setMessageText('')
        }
        loadMessages(id)
      }
      React.useEffect(() => {
        if (page === 'channels' && activeChannel) loadMessages(activeChannel)
      }, [refreshToken, page])

      const view = data && data.view
      const summary = view && view.summary
      const units = data && Array.isArray(data.units) ? data.units : []
      const bots = data && Array.isArray(data.bots) ? data.bots : []
      const goals = data && Array.isArray(data.goals) ? data.goals : []
      const workItems = data && Array.isArray(data.workItems) ? data.workItems : []
      const failedDispatches = data && Array.isArray(data.failedDispatches) ? data.failedDispatches : []
      const orphanedWorkspaces = data && Array.isArray(data.orphanedWorkspaces) ? data.orphanedWorkspaces : []
      const dispatchScopedFailure = Boolean(failure) && page === 'dispatch' && (failureTitle === '派单没有完成' || failureTitle === '读取项目状态失败')
      const decisions = view && Array.isArray(view.decisionQueue) ? view.decisionQueue : []
      const anomalies = view && Array.isArray(view.anomalies) ? view.anomalies : []
      const viewGoals = view && Array.isArray(view.goals) ? view.goals : []
      const channels = data && Array.isArray(data.channels) ? data.channels : []
      const schedules = data && Array.isArray(data.schedules) ? data.schedules : []

      const verified = units.filter((u) => (u.effectiveVerification || u.state.verification) === 'passed').length
      return h('div', { className: 'wb-stack wb-work', key: page },
        failure && !dispatchScopedFailure
          ? h(ErrorBanner, {
              t, error: failure, title: failureTitle, onRetry: load,
              retryLabel: failureTitle === '读取项目状态失败' ? '重试' : '重新读取',
            })
          : null,
        loading ? h(Spinner) : null,
        page === 'control' && summary ? h('div', { className: 'wb-counts', 'aria-label': t('nav.summary') },
          h(CountCard, { label: '交付单元', value: summary.total }),
          h(CountCard, { label: '实现完成', value: summary.implementationComplete }),
          h(CountCard, { label: '验收通过', value: verified }),
          h(CountCard, { label: '已合入', value: summary.merged }),
          h(CountCard, { label: '已发布', value: summary.released })) : null,
        page === 'control' && data && data.metrics ? h('details', { className: 'wb-fold' },
          h('summary', null, t('nav.metrics')),
          h('div', { className: 'wb-muted' },
            '每验收交付 token ' + (data.metrics.tokens_per_accepted_delivery === null || data.metrics.tokens_per_accepted_delivery === undefined ? '-' : Math.round(data.metrics.tokens_per_accepted_delivery))
            + ' · 每合入 token ' + (data.metrics.tokens_per_merged_delivery === null || data.metrics.tokens_per_merged_delivery === undefined ? '-' : Math.round(data.metrics.tokens_per_merged_delivery))
            + ' · 缓存复用率 ' + (data.metrics.context_reuse_rate === null || data.metrics.context_reuse_rate === undefined ? '-' : Math.round(data.metrics.context_reuse_rate * 100) + '%')
            + ' · 人工介入 ' + data.metrics.human_intervention_count)) : null,

        // 产品目标（ProjectGoal）：新建 + 进度
        page === 'control' && h('section', null,
          h('h4', null, '产品目标（' + goals.length + '）'),
          viewGoals.map((g) => h('div', { key: g.id, className: 'wb-list-row' },
            h('span', null, g.title),
            h('span', { className: 'wb-muted' }, '实现 ' + g.implemented + '/' + g.total + ' · 验收 ' + g.verified + ' · 合入 ' + g.merged + ' · 发布 ' + g.released))),
          h('details', { className: 'wb-fold' }, h('summary', null, '新建目标'), h('div', { className: 'wb-row' },
            h('input', { className: 'wb-input', value: goalTitle, placeholder: '产品目标标题', onChange: (e) => setGoalTitle(e.target.value) }),
            h('button', {
              type: 'button', className: 'wb-btn', 'data-size': 'sm', disabled: loading || !goalTitle.trim(),
              onClick: async () => { await act({ action: 'create-goal', title: goalTitle.trim() }); setGoalTitle('') },
            }, '新建目标')))),

        // I3 Bot 管理：先展示名称、角色与共享范围；技术能力与 ID 放入可展开详情。
        page === 'team' && h('section', null,
          h('h4', null, '我的 Bot（' + bots.length + '）'),
          (Array.isArray(data && data.pendingBotProvisioning) ? data.pendingBotProvisioning : []).map((item) => {
            const bot = bots.find((b) => b.id === item.botId)
            return h(BotChatRecoveryNotice, {
              key: 'pending:' + item.id, notice: Object.assign({}, item, { bindingId: item.bindingId || item.id, displayName: bot ? (bot.displayName || bot.id) : '这个 Bot' }),
              loading, onRetry: load, onAbandon: () => abandonChatProvisioning(item),
            })
          }),
          botChatNotice && !(botChatNotice.status === 'provisioning' && Array.isArray(data && data.pendingBotProvisioning)
            && data.pendingBotProvisioning.some((p) => p.id === botChatNotice.bindingId)) ? h(BotChatRecoveryNotice, {
            notice: botChatNotice, loading,
            onRebuild: () => rebuildChat(botChatNotice),
            onRetry: () => openChat({ id: botChatNotice.botId, displayName: botChatNotice.displayName }),
            onAbandon: () => abandonChatProvisioning(botChatNotice),
          }) : null,
          impactNotice ? h('div', { className: 'wb-banner', role: 'status', 'data-bot-impact': impactNotice.botId },
            h('div', { className: 'wb-banner-grow wb-story' },
              h('strong', null, '停用影响'),
              h('span', null, (impactNotice.pmAppointment ? '这位 Bot 正在担任项目 PM。' : '')
                + '活动任务 ' + impactNotice.activeAssignments + ' 项；活动日程 ' + impactNotice.activeSchedules + ' 项；加入频道 ' + impactNotice.channelCount + ' 个；待投递消息 ' + impactNotice.pendingDeliveries + ' 条。'),
              h('span', null, impactNotice.blocked ? '下一步：先完成交接、移出频道或等活动任务收工，再停用。当前配置未改变。' : '当前没有阻断，可以停用。'))) : null,
          editingBotId && bots.find((bot) => bot.id === editingBotId) ? h(BotSettingsForm, {
            t, bot: bots.find((bot) => bot.id === editingBotId), loading,
            onCancel: () => setEditingBotId(''),
            onSave: saveBotSettings,
            onImpact: checkBotImpact,
          }) : null,
          bots.length === 0 ? h('div', { className: 'wb-muted' }, '还没有 Bot 成员。可以创建一个项目成员，或从模板加入。') : null,
          bots.map((b) => {
            const isPmMember = Array.isArray(b.appointments) && b.appointments.includes('PM')
            const shared = b.projectMember === false ? '模板（尚未加入本项目）' : (b.source === 'global' || b.source === 'global-template') ? '来自共享模板 · 仅供本项目使用' : '仅本项目可见'
            return h('div', { key: b.id, className: 'wb-list-row', 'data-bot-id': b.id },
              h('div', { className: 'wb-list-main' },
                h('span', { className: 'wb-list-title' }, (b.displayName || b.id) + (b.status === 'disabled' ? '（已停用）' : '')),
                h('span', { className: 'wb-list-sub wb-muted' }, (isPmMember ? '当前项目 PM' : '项目成员') + ' · ' + shared + ' · 配置版本 v' + String(b.configVersion || 1)),
                h('details', { className: 'wb-error-details' },
                  h('summary', null, '查看技术信息'),
                  h('div', { className: 'wb-muted wb-mono' }, b.id + ((b.capabilities || []).length ? ' · ' + (b.capabilities || []).map((c) => c.domain + ':' + (c.taskTypes || []).join('/')).join(' · ') : '')))),
              b.projectMember === false
                ? h('button', { type: 'button', className: 'wb-btn', 'data-size': 'sm', disabled: loading,
                    title: '把这份 Bot 资料加入当前项目；不会自动授予 PM',
                    onClick: async () => { await act({ action: 'join-bot-from-template', botId: b.id }) } }, '加入项目')
                : h(Fragment, null,
                    h('button', { type: 'button', className: 'wb-btn', 'data-size': 'sm', disabled: loading,
                      onClick: () => { setImpactNotice(null); setEditingBotId(b.id) } }, '设置'),
                    h('button', { type: 'button', className: 'wb-btn', 'data-size': 'sm', disabled: loading || !workspaceId,
                      title: workspaceId ? '打开这个 Bot 的主对话；从未绑定时才创建' : '缺少 workspaceId，无法建会话',
                      onClick: () => openChat(b) }, isPmMember ? '和项目 PM 对话' : '打开对话')))
          }),
          h('details', { className: 'wb-fold' }, h('summary', null, '创建 Bot（高级）'),
          h('div', { className: 'wb-row' },
            h('input', { className: 'wb-input', value: botId, placeholder: 'Bot ID', onChange: (e) => setBotId(e.target.value) }),
            h('input', { className: 'wb-input', value: botDomain, placeholder: '领域 domain', onChange: (e) => setBotDomain(e.target.value) }),
            h('input', { className: 'wb-input', value: botTaskType, placeholder: '任务类型 taskType', onChange: (e) => setBotTaskType(e.target.value) }),
            h('select', { className: 'wb-select', value: botRisk, onChange: (e) => setBotRisk(e.target.value) },
              ['quick', 'standard', 'strict'].map((r) => h('option', { key: r, value: r }, r))),
            h('label', { className: 'wb-filter' },
              h('input', { type: 'checkbox', checked: botGlobal, onChange: (e) => setBotGlobal(e.target.checked) }),
              h('span', null, '同时写入 profile 全局模板')),
            h('button', {
              type: 'button', className: 'wb-btn', 'data-size': 'sm', disabled: loading || !botId.trim(),
              onClick: async () => {
                const profile = {
                  id: botId.trim(),
                  displayName: botId.trim(),
                  capabilities: [{ domain: botDomain.trim() || 'general', taskTypes: [botTaskType.trim() || 'implement'], tools: ['*'], maxRisk: botRisk }],
                }
                const result = await act({ action: botGlobal ? 'register-global-bot' : 'register-bot', profile })
                if (result && result.ok) { setEditingBotId(botId.trim()); setBotId('') }
              },
            }, '注册 Bot')))),
          h('div', { className: 'wb-row' },
            h('button', { type: 'button', className: 'wb-btn', 'data-size': 'sm', onClick: () => props.onNavigate && props.onNavigate('botmemory') }, '长期记忆'),
            h('button', { type: 'button', className: 'wb-btn', 'data-size': 'sm', onClick: () => props.onNavigate && props.onNavigate('schedule') }, '定时任务')),

        // I3 项目成员与 PM 任职：更换 PM Bot 是独立操作，不通过改显示名或换会话完成。
        page === 'members' && data && h('section', null, (() => {
          const activePm = (data.appointments || []).find((a) => a.role === 'PM' && a.status === 'active')
          const activePmBot = activePm && bots.find((b) => b.id === activePm.botId)
          return h(Fragment, null,
            h('h4', null, '项目成员与 PM 任职'),
            h('div', { className: 'wb-muted' }, '在任 PM：' + (activePmBot ? activePmBot.displayName : activePm ? activePm.botId : '尚未任命')),
            h('div', { className: 'wb-muted' }, '更换 PM 只变更项目任职与授权；原 Bot 保留自己的历史与私人记忆，新 PM 只接获授权的项目资料。新 PM 需要先有自己的主对话，才能被任命。'),
            bots.filter((b) => b.projectMember !== false).map((b) => {
              const isPm = (b.appointments || []).includes('PM')
              return h('div', { key: 'member-' + b.id, className: 'wb-list-row', 'data-member-bot': b.id },
                h('div', { className: 'wb-list-main' },
                  h('span', { className: 'wb-list-title' }, b.displayName || b.id),
                  h('span', { className: 'wb-list-sub wb-muted' }, (isPm ? '当前 PM' : '项目成员') + (b.status === 'disabled' ? ' · 已停用' : ''))),
                isPm ? h('span', { className: 'wb-muted' }, '在任') : h('button', {
                  type: 'button', className: 'wb-btn', 'data-size': 'sm', disabled: loading || b.status === 'disabled',
                  onClick: async () => { await act({ action: 'appoint-pm', botId: b.id }) },
                }, '任命为 PM'))
            })
          )
        })()),

        // 交付单元：列表 + 新建 + 四轴推进
        page === 'control' && h('section', null,
          h('h4', null, '交付单元（' + units.length + '）'),
          h('details', { className: 'wb-fold' }, h('summary', null, '新建交付单元'),
          h('div', { className: 'wb-row' },
            h('input', { className: 'wb-input', value: unitTitle, placeholder: '交付单元标题', onChange: (e) => setUnitTitle(e.target.value) }),
            h('select', { className: 'wb-select', value: unitGoal, onChange: (e) => setUnitGoal(e.target.value) },
              [{ value: '', label: '关联目标（可选）' }].concat(goals.map((g) => ({ value: g.id, label: g.title }))).map((o) => h('option', { key: o.value, value: o.value }, o.label))),
            h('button', {
              type: 'button', className: 'wb-btn', 'data-size': 'sm', disabled: loading || !unitTitle.trim(),
              onClick: async () => { await act({ action: 'create-unit', title: unitTitle.trim(), goalId: unitGoal || undefined }); setUnitTitle('') },
            }, '新建交付单元'))),
          units.map((u) => {
            const d = draftOf(u.id)
            const targets = CONTROL_AXIS_VALUES[d.axis] || []
            return h('details', { key: u.id, className: 'wb-unit' },
              h('summary', null, h('span', { className: 'wb-unit-line' },
                h('strong', { title: u.title || u.id }, u.title || u.id), unitStatus(u, t))),
              h('div', { className: 'wb-muted' },
                '实现：' + ({ pending: '待开始', active: '进行中', complete: '已完成', blocked: '受阻' }[u.state.implementation] || u.state.implementation)
                + ' · 验收：' + ({ pending: '待验收', passed: '已通过', rejected: '未通过', stale: '证据已失效' }[u.effectiveVerification || u.state.verification] || (u.effectiveVerification || u.state.verification))
                + ' · 合入：' + ({ not_started: '未开始', pr_open: '待合入', merged: '已合入', conflict: '有冲突' }[u.state.integration] || u.state.integration)
                + ' · 发布：' + ({ not_released: '未发布', deployed: '已部署', release_verified: '已验证', rolled_back: '已回滚' }[u.state.release] || u.state.release)),
              h('div', { className: 'wb-muted wb-mono' }, u.id),
              u.worktree ? h('div', { className: 'wb-muted' },
                u.worktree.verified
                  ? '工作树已通过核验。'
                  : '工作树尚未通过核验，不能作为已核验的执行位置；已有记录保留。请检查路径、分支与授权范围后重新绑定。',
                h('details', { className: 'wb-error-details' },
                  h('summary', null, '查看工作树详情'),
                  h('span', null, '路径：' + (u.worktree.absolutePath || '—') + ' · 分支：' + (u.worktree.branch || '—') + ' · 提交：' + String(u.worktree.commitSha || u.worktree.headSha || '—').slice(0, 10)
                    + (u.worktree.unresolved ? ' · 未解决：' + (Array.isArray(u.worktree.reasons) ? u.worktree.reasons.join('、') : (u.worktree.reason || '需要重新核验')) : '')))) : null,
              h('details', { className: 'wb-fold', 'data-unit-advanced': u.id },
                h('summary', null, '高级详情 · 手工调整交付状态'),
                h('div', { className: 'wb-row' },
                  h('select', { className: 'wb-select', value: d.axis, onChange: (e) => setDraft(u.id, { axis: e.target.value, to: (CONTROL_AXIS_VALUES[e.target.value] || [])[0] }) },
                    [['implementation', '实现进度'], ['verification', '独立验收'], ['integration', '合入'], ['release', '发布']].map(([axis, label]) => h('option', { key: axis, value: axis }, label))),
                  h('select', { className: 'wb-select', value: d.to, onChange: (e) => setDraft(u.id, { to: e.target.value }) },
                    targets.map((v) => h('option', { key: v, value: v }, v))),
                  h('input', {
                    className: 'wb-input',
                    value: factsDraft[u.id] !== undefined ? factsDraft[u.id] : JSON.stringify(u.facts || {}),
                    placeholder: '晋级事实 JSON（如 {"currentSha":"...","evidence":[...]}）',
                    onChange: (e) => setFactsDraft(Object.assign({}, factsDraft, { [u.id]: e.target.value })),
                  }),
                  h('button', { type: 'button', className: 'wb-btn', 'data-size': 'sm', disabled: loading,
                    onClick: async () => {
                      let facts = {}
                      const raw = factsDraft[u.id] !== undefined ? factsDraft[u.id] : JSON.stringify(u.facts || {})
                      try { facts = raw.trim() ? JSON.parse(raw) : {} } catch (err) { setFailure(err); setFailureTitle('晋级事实不是有效的 JSON'); return }
                      await act({ action: 'advance', unitId: u.id, axis: d.axis, to: d.to, facts })
                    } }, '推进'))
              )
            )
          })),

        // Worktree 绑定：属于高级详情；未通过核验时说明原因和下一步，不显示成“已绑定成功”。
        page === 'dispatch' && h('details', { className: 'wb-fold' },
          h('summary', null, '高级详情 · 工作树绑定'),
          h('div', { className: 'wb-muted' }, '给交付单元指定受控工作树。路径、分支与授权范围会由系统核验；未通过时不会当作可用工作树。'),
          h('div', { className: 'wb-row' },
            h('select', { className: 'wb-select', value: wtUnit, onChange: (e) => setWtUnit(e.target.value) },
              [{ value: '', label: '选择交付单元' }].concat(units.map((u) => ({ value: u.id, label: u.title || u.id }))).map((o) => h('option', { key: o.value, value: o.value }, o.label))),
            h('input', { className: 'wb-input', value: wtPath, placeholder: '工作树绝对路径', onChange: (e) => setWtPath(e.target.value) }),
            h('input', { className: 'wb-input', value: wtBranch, placeholder: '分支（可选）', onChange: (e) => setWtBranch(e.target.value) }),
            h('input', { className: 'wb-input', value: wtBaseline, placeholder: '起始提交 SHA（可选）', onChange: (e) => setWtBaseline(e.target.value) }),
            h('input', { className: 'wb-input', value: wtGranted, placeholder: '授权路径，逗号分隔（如 src/pay/**）', onChange: (e) => setWtGranted(e.target.value) }),
            h('button', {
              type: 'button', className: 'wb-btn', 'data-size': 'sm', disabled: loading || !wtUnit || !wtPath.trim(),
              onClick: async () => {
                setWorktreeNotice(null)
                const result = await act({ action: 'bind-worktree', unitId: wtUnit, absolutePath: wtPath.trim(),
                  branch: wtBranch.trim() || undefined, baselineSha: wtBaseline.trim() || undefined,
                  grantedPaths: wtGranted.split(',').map((s) => s.trim()).filter(Boolean) })
                if (result && result.binding) {
                  const reason = result.binding.reason || (Array.isArray(result.binding.reasons) ? result.binding.reasons.join('、') : '')
                  setWorktreeNotice(result.binding.verified
                    ? { tone: 'ok', text: '工作树已通过核验并绑定。' }
                    : { tone: 'warn', text: '工作树还没有通过核验：' + (reason || '路径、分支或授权范围不符合要求') + '。已有记录保留；请修正后重新绑定，或换一个已核验的工作树。' })
                }
                if (result) setWtPath('')
              },
            }, '核验并绑定工作树')),
          worktreeNotice ? h('div', { className: 'wb-banner', role: 'status', 'data-tone': worktreeNotice.tone === 'ok' ? undefined : 'warn' },
            h('span', { className: 'wb-banner-grow' }, worktreeNotice.text)) : null),

        // 工作项（WorkItem）：新建 + 列表
        page === 'dispatch' && h('section', null,
          h('h4', null, '工作项（' + workItems.length + '）'),
          workItems.length === 0 ? h('div', { className: 'wb-muted' }, '暂无工作项') : null,
          workItems.map((w) => {
            const abnormal = (Array.isArray(data.abnormalDispatches) ? data.abnormalDispatches : []).filter((item) => item && item.workItemId === w.id)
            const detail = data.workItemDetails && data.workItemDetails[w.id] ? data.workItemDetails[w.id] : null
            return h('div', { key: w.id, className: 'wb-work-item', 'data-work-item': w.id },
              h('div', { className: 'wb-list-row' },
                h('span', null, (w.title || w.id) + ' · ' + (w.type || 'implement') + ' · ' + (w.status || 'pending')),
                h('span', { className: 'wb-muted' }, '单元 ' + (w.deliveryUnitId || '-'))),
              detail ? h('details', { className: 'wb-fold', 'data-work-detail': w.id },
                h('summary', null, '预期 / 实际 / 证据 / 下一步'),
                detail.error ? h('div', { role: 'alert' }, String(detail.error)) : null,
                h('div', { 'data-detail-section': 'expected' }, h('strong', null, '预期：'), String(detail.expected && detail.expected.title || w.title || w.id) + ' · ' + String(detail.expected && detail.expected.type || w.type || 'implement') + (detail.expected && detail.expected.acceptanceCriteria && detail.expected.acceptanceCriteria.length ? ' · 验收标准 ' + detail.expected.acceptanceCriteria.map((c) => typeof c === 'string' ? c : (c.id || c.title || c.text || JSON.stringify(c))).join('；') : ' · 验收标准未记录') + (detail.expected && detail.expected.criteriaRevision !== null && detail.expected.criteriaRevision !== undefined ? ' · 标准版本 ' + String(detail.expected.criteriaRevision) : ' · 标准版本未知')),
                h('div', { 'data-detail-section': 'actual' }, h('strong', null, '实际：'), '工作项 ' + String(detail.actual && detail.actual.workItemStatus || 'unknown') + ' · 验收 ' + String(detail.actual && detail.actual.verification || 'unknown') + ' · 合入 ' + String(detail.actual && detail.actual.integration || 'unknown') + ' · 发布 ' + String(detail.actual && detail.actual.release || 'unknown') + (detail.actual && detail.actual.runs && detail.actual.runs.length ? ' · 最近 Run ' + detail.actual.runs.map((r) => String(r.id || '?') + ' / ' + String(r.botId || '?') + ' / ' + String(r.status || 'unknown')).join('；') : ' · 尚无有记录的 Run')),
                h('div', { 'data-detail-section': 'evidence' }, h('strong', null, '证据：'), detail.evidence && detail.evidence.length ? detail.evidence.map((e) => String(e.kind || '?') + ' ' + String(e.id || '') + ' [' + String(e.source || 'unknown') + '/' + String(e.validity || 'unknown') + '] ' + String(e.summary || '')).join('；') : '暂无可列证据（缺证据不等于通过）'),
                h('div', { 'data-detail-section': 'next' }, h('strong', null, '下一步：'), String(detail.next || '未知状态先核对原文与外部事实。'))) : null,
              abnormal.map((item) => {
                const checked = dispatchRecheck[item.requestKey]
                const probe = checked && checked.probe
                const story = abnormalDispatchStory(item)
                const bot = bots.find((b) => b.id === (item.chosenBotId || item.targetBotId))
                const probeText = probe
                  ? probe.live === true ? '宿主有正在运行的会话'
                    : probe.live === false ? '宿主当前未发现正在运行的会话'
                      : '暂时无法判断宿主是否已启动'
                  : ''
                const probeAdvice = probe
                  ? probe.live === true
                    ? '如果确认这是本次任务的会话，请点「确认已启动，恢复关联」；不要释放占用。'
                    : probe.live === false
                      ? '这还不能证明任务从未启动。请核对关联会话和宿主记录后再选择；无法确认时保留占用，不要重派。'
                      : '仍无法判断。请保留占用，核对原始会话和宿主记录后再处置。'
                  : ''
                const canConfirmNotStarted = item.status === 'unknown'
                const canConfirmStarted = Boolean(item.session && item.session.dshSessionId)
                return h('details', { key: item.requestKey, className: 'wb-fold', 'data-abnormal-dispatch': item.requestKey, open: true },
                  h('summary', null, '异常任务 · ' + story.title + ' · ' + (bot ? bot.displayName : (item.chosenBotId || item.targetBotId || '尚未确认负责人'))),
                  h('div', { className: 'wb-story wb-recovery' },
                    h('span', null, '发生了什么：' + story.what),
                    h('span', null, '已有内容：' + story.keep),
                    h('span', null, '下一步：' + story.next),
                    h('span', { className: 'wb-muted' }, item.session ? '可能关联的会话：' + item.session.name + '（' + statusLabel(item.session.status, t) + '）' : '尚未找到关联会话。'),
                  ),
                  checked ? h('div', { className: 'wb-banner', role: 'status', 'data-dispatch-recheck': item.requestKey },
                    h('div', { className: 'wb-banner-grow wb-story' },
                      h('span', null, '最近核对：' + probeText + '。'),
                      h('span', null, '下一步：' + probeAdvice),
                    )) : null,
                  h('div', { className: 'wb-row' },
                    h('button', { type: 'button', className: 'wb-btn', 'data-size': 'sm', disabled: loading,
                      onClick: async () => { const r = await act({ action: 'recheck-dispatch', requestKey: item.requestKey }); if (r && r.probe) setDispatchRecheck((prev) => Object.assign({}, prev, { [item.requestKey]: r })) } }, '重新核对宿主'),
                    canConfirmNotStarted ? h('button', { type: 'button', className: 'wb-btn', 'data-size': 'sm', disabled: loading,
                      onClick: async () => { if (typeof window !== 'undefined' && typeof window.confirm === 'function' && !window.confirm('确认该任务从未启动？将释放工作项占用并结束预建会话；确认前请先核对宿主记录。')) return; await act({ action: 'resolve-dispatch', requestKey: item.requestKey, decision: 'not_started' }) } }, '确认未启动，释放占用') : null,
                    canConfirmStarted ? h('button', { type: 'button', className: 'wb-btn', 'data-size': 'sm', disabled: loading,
                      onClick: async () => { if (typeof window !== 'undefined' && typeof window.confirm === 'function' && !window.confirm('确认宿主已经启动？将恢复该派单与会话、执行记录的关联，不会重新启动任务。')) return; await act({ action: 'resolve-dispatch', requestKey: item.requestKey, decision: 'started' }) } }, '确认已启动，恢复关联') : null),
                  h('details', { className: 'wb-error-details' },
                    h('summary', null, '查看技术详情'),
                    h('pre', { className: 'wb-event-raw' }, [
                      '请求键：' + String(item.requestKey || '—') + ' · 状态：' + String(item.status || '—') + ' · 错误码：' + String(item.errorCode || '—'),
                      '占用原因：' + String(item.occupancyReason || item.errorMessage || '—'),
                      '负责人标识：' + String(item.chosenBotId || item.targetBotId || '—'),
                      item.session ? '关联会话：' + String(item.session.name || '—') + ' · ' + String(item.session.status || '—') + ' · DSH ' + String(item.session.dshSessionId || '—') : '关联会话：未找到',
                      checked && checked.probe ? '最近核对：' + String(checked.probe.state || '—') + (checked.probe.note ? ' · ' + checked.probe.note : '') + (checked.probe.reason ? ' · ' + checked.probe.reason : '') : '',
                      checked && checked.at ? '核对时间：' + String(checked.at) : '',
                    ].filter(Boolean).join('\n'))))
              }))
          }),
          h('details', { className: 'wb-fold' }, h('summary', null, '新建工作项'),
          h('div', { className: 'wb-row' },
            h('select', { className: 'wb-select', value: workUnit, onChange: (e) => setWorkUnit(e.target.value) },
              [{ value: '', label: '选择交付单元' }].concat(units.map((u) => ({ value: u.id, label: u.title || u.id }))).map((o) => h('option', { key: o.value, value: o.value }, o.label))),
            h('input', { className: 'wb-input', value: workTitle, placeholder: '工作项标题', onChange: (e) => setWorkTitle(e.target.value) }),
            h('select', { className: 'wb-select', value: workType, onChange: (e) => setWorkType(e.target.value) },
              ['implement', 'research', 'design', 'qa', 'security', 'performance', 'review', 'release', 'docs'].map((x) => h('option', { key: x, value: x }, x))),
            h('button', {
              type: 'button', className: 'wb-btn', 'data-size': 'sm', disabled: loading || !workUnit || !workTitle.trim(),
              onClick: async () => { await act({ action: 'create-work-item', deliveryUnitId: workUnit, title: workTitle.trim(), type: workType }); setWorkTitle('') },
            }, '新建工作项')))),

        // 派单（dispatch）：I2 统一入口；自动/指定都由服务端决定并回传真实负责人。
        page === 'dispatch' && data && h('div', { className: 'wb-row', 'data-scheduler-mode': data.scheduler ? data.scheduler.mode : 'unified' },
          h('span', { className: 'wb-muted' }, '项目调度：' + (data.scheduler && data.scheduler.mode === 'legacy' ? 'legacy（旧路径，只读迁移前状态）' : 'unified（统一派单，唯一可写路径）')),
          data.scheduler && data.scheduler.mode === 'legacy'
            ? h('button', { type: 'button', className: 'wb-btn', 'data-size': 'sm', disabled: loading,
                onClick: async () => { const result = await act({ action: 'scheduler-mode', mode: 'unified', expectedMode: 'legacy' }); if (result && result.changed) setFailure(null) } }, '启用统一调度')
            : null),
        page === 'dispatch' && data && h('div', { className: 'wb-row', 'data-work-policy': data.workPolicy && data.workPolicy.parallelSameBot ? 'parallel' : 'single' },
          h('span', { className: 'wb-muted' }, '同一 Bot 多方向并行：' + (data.workPolicy && data.workPolicy.parallelSameBot ? '已启用（由 PM 决定；不同工作项可并行，同一工作项仍唯一负责人、同单位不得自建自验）' : '未启用（每个 Bot 在本项目同时只接一个方向）')),
          h('button', { type: 'button', className: 'wb-btn', 'data-size': 'sm', disabled: loading || !data.scheduler || data.scheduler.mode !== 'unified',
            onClick: async () => { await act({ action: 'set-work-policy', parallelSameBot: !(data.workPolicy && data.workPolicy.parallelSameBot), reason: 'PM 在面板显式设置' }) },
          }, data.workPolicy && data.workPolicy.parallelSameBot ? '关闭多方向并行' : '启用多方向并行')),
        page === 'dispatch' && orphanedWorkspaces.length > 0 ? h('section', { 'data-orphan-workspaces': String(orphanedWorkspaces.length) },
          h('h4', null, '需要你确认的工作树占用（' + orphanedWorkspaces.length + '）'),
          orphanedWorkspaces.map((ws) => {
            const known = String(ws.orphanReason || '')
            const why = known.includes('HOST_RESTART') ? 'DSH 重启后，系统无法确认原来的执行进程是否已经停止'
              : known.includes('HEARTBEAT') ? '任务心跳超时，但系统无法确认旧执行进程是否已经停止'
                : known.includes('SUPERSEDED') ? '执行会话失联，但系统无法确认旧执行进程是否已经停止'
                  : '旧执行没有提供可靠的“已停止”回执'
            return h('div', { key: ws.id, className: 'wb-recovery', 'data-orphan-workspace': ws.id },
              h('strong', null, '这份工作树仍处于保护状态'),
              h('span', null, '发生了什么：' + why + '。为避免新旧执行同时写入，系统保留了工作树锁，没有自动交给下一个任务。'),
              h('span', null, '已有内容：工作树、提交和未提交改动都保留着；系统没有暂存、提交、清理或重置它们。'),
              h('span', null, '下一步：先到宿主/进程侧确认旧执行已经全部停止；确认后再释放占用。如果不确定，请不要释放。释放只是解除写锁，不会删除工作树。'),
              h('div', { className: 'wb-row' },
                h('button', {
                  type: 'button', className: 'wb-btn', 'data-size': 'sm', disabled: loading,
                  'data-recover-orphan': ws.id,
                  onClick: async () => {
                    if (typeof window !== 'undefined' && typeof window.confirm === 'function'
                      && !window.confirm('请再次确认：你已经核对并确保旧执行进程/会话已全部停止。\n工作树：' + String(ws.path || '—') + '\n原占用：' + String(ws.owner || '—') + ' / 第 ' + String(ws.epoch === null || ws.epoch === undefined ? '—' : ws.epoch) + ' 代\n\n释放只会解除占用，不会删除或清理工作树中的任何文件。')) return
                    await act({
                      action: 'recover-orphan-workspace', workspaceId: ws.id, confirmed: true,
                      note: '面板操作者确认：已核对旧执行进程/会话已全部停止',
                    })
                  },
                }, '我已确认旧执行已停止并释放'),
              ),
              h('details', { className: 'wb-error-details' },
                h('summary', null, '查看工作树技术详情'),
                h('span', null, '路径：' + String(ws.path || '—') + ' · 分支：' + String(ws.branch || '—') + ' · 占用者：' + String(ws.owner || '—') + ' · 代次：' + String(ws.epoch) + ' · 原因：' + String(ws.orphanReason || '—'))),
            )
          })) : null,
        page === 'dispatch' && failedDispatches.length > 0 ? h('section', { 'data-failed-dispatches': String(failedDispatches.length) },
          h('h4', null, '未成功的派单（' + failedDispatches.length + '）'),
          h('div', { className: 'wb-muted' }, '这些是已落库的失败记录，刷新后仍保留。核对原因后再次派单会记为一次新尝试，旧失败不会覆盖或自动重试。'),
          failedDispatches.map((item, index) => {
            const story = errorStory({ code: item.errorCode || 'SPAWN_FAILED', message: item.errorMessage || '' })
            return h('details', { key: item.requestKey || item.id, className: 'wb-fold', 'data-failed-dispatch': item.requestKey || item.id, open: index === 0 },
              h('summary', null, '失败记录 · ' + (item.workItemTitle || '项目任务') + ' · ' + story.title),
              h('div', { className: 'wb-story wb-recovery' },
                h('span', null, '发生了什么：' + story.what),
                h('span', null, '已有内容：' + story.keep),
                h('span', null, '下一步：' + story.next + ' 可在上方“手动派单（高级）”再次尝试；将创建新尝试，不会覆盖这条失败记录。'),
                item.retryOf ? h('span', { className: 'wb-muted' }, '这是此前失败尝试 ' + String(item.retryOf).slice(-18) + ' 的新尝试。') : null,
              ),
              h('details', { className: 'wb-error-details' },
                h('summary', null, '查看技术详情'),
                h('pre', { className: 'wb-event-raw' }, [
                  '请求键：' + String(item.requestKey || '—'), item.retryOf ? '重试自：' + String(item.retryOf) : '',
                  '错误码：' + String(item.errorCode || '—'), '状态：' + String(item.status || '—'),
                  item.chosenBotId ? '尝试负责人：' + String(item.chosenBotId) : '',
                  '时间：' + String(item.updatedAt || item.createdAt || '—'), '原始信息：' + String(item.errorMessage || '—'),
                ].filter(Boolean).join('\n'))),
            )
          })) : null,
        page === 'dispatch' && h(DispatchForm, {
          t, actions, hub, root, loading, setFailure, act, units, bots, workItems,
          failure: dispatchScopedFailure ? failure : null, failedDispatches,
          schedulerMode: data && data.scheduler ? data.scheduler.mode : 'unified',
        }),

        // 频道 / 群聊（ADR-0010）
        page === 'channels' && h('section', { className: 'wb-chat' },
          h('aside', { className: 'wb-directory' },
          h('h4', null, '频道（' + channels.length + '）'),
          h('details', { className: 'wb-fold' }, h('summary', null, '新建频道'),
          h('div', { className: 'wb-row' },
            h('input', { className: 'wb-input', value: channelName, placeholder: '频道名', onChange: (e) => setChannelName(e.target.value) }),
            h('select', { className: 'wb-select', value: channelKind, onChange: (e) => setChannelKind(e.target.value) },
              ['group', 'direct', 'topic'].map((k) => h('option', { key: k, value: k }, k))),
            h('button', {
              type: 'button', className: 'wb-btn', 'data-size': 'sm', disabled: loading || !channelName.trim(),
              onClick: async () => {
                const result = await act({ action: 'create-channel', name: channelName.trim(), kind: channelKind })
                if (result) { setChannelName(''); if (result.channel) switchChannel(result.channel.id) }
              },
            }, '新建频道'))),
          channels.length === 0 ? h('div', { className: 'wb-muted' }, '还没有频道。') : null,
          channels.map((c) => h('div', { key: c.id, className: 'wb-list-row' },
            h('button', {
              type: 'button', className: 'wb-btn', 'data-size': 'sm', 'data-active': activeChannel === c.id ? 'true' : 'false',
              disabled: loading, onClick: () => switchChannel(c.id),
            }, h('span', null, c.name), h('span', { className: 'wb-muted' }, (c.memberCount || 0) + ' 人'))))),
          h('div', { className: 'wb-conversation' },
          h('h4', null, activeChannel ? (channels.find((c) => c.id === activeChannel) || {}).name : '选择频道'),
          activeChannel ? h('div', { className: 'wb-row' },
            h('select', { className: 'wb-select', value: memberBotId, onChange: (e) => setMemberBotId(e.target.value) },
              [{ value: '', label: '选择 Bot 加入频道' }].concat(bots.map((b) => ({ value: b.id, label: b.displayName || b.id }))).map((o) => h('option', { key: o.value, value: o.value }, o.label))),
            h('button', {
              type: 'button', className: 'wb-btn', 'data-size': 'sm', disabled: loading || !memberBotId,
              onClick: async () => { await act({ action: 'add-channel-member', channelId: activeChannel, memberType: 'bot', memberId: memberBotId }); setMemberBotId('') },
            }, '加入频道')) : null,
          activeChannel ? h('div', { className: 'wb-stack' },
            h('div', { className: 'wb-history', ref: historyRef },
            messages.length === 0 ? h('div', { className: 'wb-muted' }, '暂无消息') : null,
            messages.map((m) => h('div', { key: m.id, className: 'wb-list-row wb-message' },
              h('div', null, h('strong', null, m.senderId), h('span', { className: 'wb-muted' }, '  ' + formatFullTime(m.createdAt, props.lang)),
                m.replyTo ? h('div', { className: 'wb-quote' }, truncate((messages.find((row) => row.id === m.replyTo) || {}).content || m.replyTo, 80)) : null,
                h('div', { className: 'wb-message-body' }, m.content)),
              h('button', { type: 'button', className: 'wb-btn', 'data-size': 'sm', onClick: () => setReplyTo(m.replyTo || m.id) }, '回复'))),
            reads.length > 0 ? h('div', { className: 'wb-muted' }, '已读：' + reads.map((r) => r.memberId + ' @ ' + String(r.lastReadAt || '').slice(11, 19)).join(' · ')) : null),
            h('div', { className: 'wb-row' },
              h('input', { className: 'wb-input', value: messageText, placeholder: replyTo ? ('回复 ' + replyTo + '（点「取消回复」）') : '发送消息…', onChange: (e) => setMessageText(e.target.value) }),
              h('select', { className: 'wb-select', value: mentionBotId, onChange: (e) => setMentionBotId(e.target.value) },
                [{ value: '', label: '不@' }].concat(bots.map((b) => ({ value: b.id, label: '@' + (b.displayName || b.id) }))).map((o) => h('option', { key: o.value, value: o.value }, o.label))),
              replyTo ? h('button', { type: 'button', className: 'wb-btn', 'data-size': 'sm', onClick: () => setReplyTo('') }, '取消回复') : null,
              h('button', {
                type: 'button', className: 'wb-btn', 'data-size': 'sm', disabled: loading || !messageText.trim(),
                onClick: async () => {
                  const cid = activeChannel
                  const posted = await act({ action: 'post-message', channelId: cid, senderType: 'human', senderId: 'panel', content: messageText.trim(), mentions: mentionBotId ? [mentionBotId] : [], replyTo: replyTo || undefined })
                  if (!posted) return
                  setMessageText(''); setReplyTo('')
                  await loadMessages(cid)
                },
              }, '发送'))) : null)),

        // 日程（ADR-0010）
        page === 'schedule' && h('section', null,
          h('h4', null, '日程（' + schedules.length + '）'),
          h('details', { className: 'wb-fold' }, h('summary', null, '新建日程'),
          h('div', { className: 'wb-row' },
            h('input', { className: 'wb-input', value: scheduleName, placeholder: '日程名称', onChange: (e) => setScheduleName(e.target.value) }),
            h('select', { className: 'wb-select', value: scheduleBot, onChange: (e) => setScheduleBot(e.target.value) },
              [{ value: '', label: '选择 Bot' }].concat(bots.map((b) => ({ value: b.id, label: b.displayName || b.id }))).map((o) => h('option', { key: o.value, value: o.value }, o.label))),
            h('select', { className: 'wb-select', value: scheduleChannel, onChange: (e) => setScheduleChannel(e.target.value) },
              [{ value: '', label: '投递频道（可选）' }].concat(channels.map((c) => ({ value: c.id, label: c.name }))).map((o) => h('option', { key: o.value, value: o.value }, o.label))),
            h('select', { className: 'wb-select', value: scheduleKind, onChange: (e) => setScheduleKind(e.target.value) },
              ['once', 'cron'].map((k) => h('option', { key: k, value: k }, k))),
            h('input', {
              className: 'wb-input', value: scheduleWhen,
              placeholder: scheduleKind === 'once' ? 'runAt（ISO，如 2026-12-20T09:00:00Z）' : 'cron 5 段（如 */5 * * * *）',
              onChange: (e) => setScheduleWhen(e.target.value),
            })),
          h('div', { className: 'wb-row' },
            h('input', { className: 'wb-input', value: schedulePrompt, placeholder: '提示词', onChange: (e) => setSchedulePrompt(e.target.value) }),
            h('button', {
              type: 'button', className: 'wb-btn', 'data-size': 'sm', disabled: loading || !scheduleName.trim() || !scheduleBot || !schedulePrompt.trim() || !scheduleWhen.trim(),
              onClick: async () => {
                const payload = {
                  action: 'create-schedule', name: scheduleName.trim(), botId: scheduleBot, prompt: schedulePrompt.trim(),
                  kind: scheduleKind, channelId: scheduleChannel || undefined,
                }
                if (scheduleKind === 'cron') payload.cron = scheduleWhen.trim(); else payload.runAt = scheduleWhen.trim()
                await act(payload)
                setScheduleName(''); setSchedulePrompt(''); setScheduleWhen('')
              },
            }, '新建日程'))),
            h('button', { type: 'button', className: 'wb-btn', 'data-size': 'sm', disabled: loading,
              onClick: () => act({ action: 'tick-schedules' }) }, '触发到期日程'),
          schedules.map((s) => h('div', { key: s.id, className: 'wb-list-row' },
            h('span', null, s.name + ' · bot:' + s.botId + ' · ' + s.kind + ' · ' + s.status + ' · next:' + (s.nextRunAt || '-')),
            s.status === 'active' ? h('button', { type: 'button', className: 'wb-btn', 'data-size': 'sm', disabled: loading, onClick: () => act({ action: 'pause-schedule', id: s.id }) }, '暂停') : null,
            s.status === 'paused' ? h('button', { type: 'button', className: 'wb-btn', 'data-size': 'sm', disabled: loading, onClick: () => act({ action: 'resume-schedule', id: s.id }) }, '恢复') : null,
            (s.status === 'active' || s.status === 'paused') ? h('button', { type: 'button', className: 'wb-btn', 'data-size': 'sm', disabled: loading, onClick: () => act({ action: 'cancel-schedule', id: s.id }) }, '取消') : null))),

        // 状态异常
        page === 'review' && h('div', { className: 'wb-row' },
          h('button', { type: 'button', className: 'wb-btn', disabled: loading, onClick: () => act({ action: 'reconcile' }) }, h(RefreshIcon), '运行对账'),
          data && !decisions.length && !anomalies.length ? h('span', { className: 'wb-muted' }, t('nav.clear')) : null),
        page === 'review' && anomalies.length > 0 ? h('section', null,
          h('h4', null, '状态异常（' + anomalies.length + '）'),
          anomalies.map((a) => h('div', { key: a.id, className: 'wb-list-row' },
            h('span', null, '[' + a.severity + '] ' + a.check + ' · ' + a.impact),
            h('button', { type: 'button', className: 'wb-btn', 'data-size': 'sm', onClick: () => act({ action: 'resolve-anomaly', id: a.id }), disabled: loading }, '已处理')))) : null,

        // 待决策：批准推荐 / 驳回
        page === 'review' && decisions.length > 0 ? h('section', null,
          h('h4', null, '待决策（' + decisions.length + '）'),
          decisions.map((d) => {
            const highImpact = d.irreversible === true || d.highImpact === true || d.requiresConfirmation === true
            const submitControlDecision = async (answer, verb) => {
              if (highImpact) {
                const ask = typeof globalThis.confirm === 'function' ? globalThis.confirm : null
                const scope = '对象：' + String(d.subjectId || d.id) + '\n后果：' + String(d.consequences || d.impact || '未提供，须先核对原文') + '\n期限：' + String(d.deadline || '缺失（旧批准将被拒绝）') + '\n版本：' + String(d.revision !== undefined ? d.revision : '未知') + '\n批准使用期：' + String(d.approvalValidUntil || '批准时由服务端签发')
                if (!ask || !ask('高影响/不可逆决策，确定' + verb + '？\n' + scope + '\n确认后会记录为人工批准，不能撤销。')) return
              }
              return act({ action: 'decide', id: d.id, answer, decidedBy: 'panel', confirmed: highImpact, expectedRevision: d.revision })
            }
            return h('div', { key: d.id, className: 'wb-list-row', 'data-decision-id': d.id },
              h('div', { className: 'wb-stack' },
                h('strong', null, (highImpact ? '⚠ 高影响 · ' : '') + String(d.question || '')),
                h('span', { className: 'wb-muted' }, '对象 ' + String(d.subjectId || d.id) + ' · v' + String(d.revision !== undefined ? d.revision : '未知') + ' · 答复截止 ' + String(d.deadline || '缺失')),
                h('span', { className: 'wb-muted' }, '后果：' + String(d.consequences || d.impact || '未提供，须先核对原文')),
                h('span', { className: 'wb-muted' }, '使用期限：' + String(d.approvalValidUntil || '批准时由服务端签发') + ' · 当前来源：' + String(d.approvalSource || (d.humanApproved ? 'human' : '尚无有效批准'))),
                (d.evidenceIds && d.evidenceIds.length) || d.binding ? h('details', null,
                  h('summary', null, '查看证据与范围绑定'),
                  h('pre', { className: 'wb-event-raw' }, JSON.stringify({ evidenceIds: d.evidenceIds || [], binding: d.binding || null }, null, 2))) : null),
              h('button', { type: 'button', className: 'wb-btn', 'data-size': 'sm', disabled: loading,
                onClick: () => submitControlDecision(d.recommended !== undefined && d.recommended !== null ? d.recommended : 'approved', '批准推荐') }, highImpact ? '审阅并确认批准' : '批准推荐'),
              h('button', { type: 'button', className: 'wb-btn', 'data-size': 'sm', disabled: loading,
                onClick: () => submitControlDecision('rejected', '驳回') }, '驳回'))
          })) : null,
      )
    }

    // ADR-0009 §9 / §11：Bot 项目记忆页（文件树 / 当前内容 / 版本历史 / 恢复 / 提案）。
    function BotMemoryTab(props) {
      const { t, actions, hub, root } = props
      const [botId, setBotId] = React.useState('')
      const [entries, setEntries] = React.useState([])
      const [selected, setSelected] = React.useState(null)
      const [current, setCurrent] = React.useState(null)
      const [history, setHistory] = React.useState([])
      const [proposals, setProposals] = React.useState([])
      const [draft, setDraft] = React.useState('')
      const [summary, setSummary] = React.useState('')
      const [newPath, setNewPath] = React.useState('')
      const [newSummary, setNewSummary] = React.useState('')
      const [newContent, setNewContent] = React.useState('')
      const [loading, setLoading] = React.useState(false)
      const [failure, setFailure] = React.useState(null)
      const [bots, setBots] = React.useState([])
      const [draftDirty, setDraftDirty] = React.useState(false)
      const [lastConflict, setLastConflict] = React.useState(null)
      const loadSeq = React.useRef(0)
      const confirmAction = (text) => typeof globalThis.confirm === 'function' ? globalThis.confirm(text) : false

      // 从控制平面加载已注册 Bot，记忆页不再要求手输 botId。
      React.useEffect(() => {
        if (!root || !actions || typeof actions.loadControlRoom !== 'function') return
        let cancelled = false
        actions.loadControlRoom(root).then((res) => {
          if (cancelled) return
          const list = res && Array.isArray(res.bots) ? res.bots : []
          setBots(list)
          if (list.length > 0) setBotId((prev) => prev || list[0].id)
        }).catch(() => { /* 无 Bot 时退回手输 */ })
        return () => { cancelled = true }
      }, [root, actions])

      const load = React.useCallback(async (path) => {
        if (!root || !botId) return
        const seq = ++loadSeq.current
        const forBot = botId
        setLoading(true)
        setFailure(null)
        setLastConflict(null)
        try {
          const params = { botId }
          if (path) params.path = path
          const data = await actions.loadBotMemory(root, params)
          if (seq !== loadSeq.current) return // 切换 Bot/项目后丢弃迟到响应，旧对象不得覆盖新编辑器。
          setEntries(Array.isArray(data.entries) ? data.entries : [])
          setProposals(Array.isArray(data.proposals) ? data.proposals : [])
          if (path) {
            if (!data.current && data.current !== null) throw Object.assign(new Error('记忆读取未返回当前对象'), { code: 'STALE_RESPONSE' })
            setCurrent(data.current || null)
            setHistory(Array.isArray(data.history) ? data.history : [])
            setDraft(data.current && typeof data.current.content === 'string' ? data.current.content : '')
            setDraftDirty(false)
          }
          return { botId: forBot }
        } catch (error) { if (seq === loadSeq.current) setFailure(error) } finally { if (seq === loadSeq.current) setLoading(false) }
      }, [root, botId, actions])

      // 选中/切换 Bot 后自动加载记忆列表（不再要求手动点刷新）。
      React.useEffect(() => {
        if (root && botId) load(null)
      }, [root, botId, load])

      const openEntry = (path) => {
        if (path === selected) return
        if (draftDirty && !confirmAction('当前记忆有未保存草稿，确定放弃并切换？')) return
        setSelected(path); setLastConflict(null); setDraftDirty(false); load(path)
      }
      const switchBot = (next) => {
        if (next === botId) return
        if (draftDirty && !confirmAction('当前记忆有未保存草稿，确定放弃并切换 Bot？')) return
        loadSeq.current += 1 // 立即作废在途响应，不等新 Bot 的加载开始。
        setBotId(next); setSelected(null); setEntries([]); setCurrent(null); setHistory([]); setProposals([]); setDraft(''); setDraftDirty(false); setLastConflict(null)
      }
      const doWrite = async () => {
        if (!selected) return
        setLoading(true)
        setFailure(null)
        try {
          await actions.saveBotMemory({ root, botId, action: 'write', path: selected, content: draft, summary, expectedVersion: current && current.version })
          setSummary(''); setDraftDirty(false)
          await load(selected)
          if (root) hub.refreshSnapshot(root, true)
        } catch (error) { setFailure(error) } finally { setLoading(false) }
      }
      const doRestore = async (version) => {
        if (!confirmAction('确定把「' + selected + '」恢复为 v' + version + ' 吗？这会追加一个新版本，不会删除历史，也不会让已失效的提案复活。')) return
        setLoading(true); setFailure(null)
        try {
          await actions.saveBotMemory({ root, botId, action: 'restore', path: selected, version })
          await load(selected)
        } catch (error) { setFailure(error) } finally { setLoading(false) }
      }
      const doArchive = async () => {
        if (!confirmAction('归档「' + selected + '」后，旧提案会失效且不会自动恢复。确定归档？')) return
        setLoading(true); setFailure(null)
        try {
          await actions.saveBotMemory({ root, botId, action: 'archive', path: selected })
          setSelected(null); setCurrent(null); setHistory([]); setDraft(''); setDraftDirty(false); await load(null)
        } catch (error) { setFailure(error) } finally { setLoading(false) }
      }
      const doDecide = async (id, decision) => {
        setLoading(true); setFailure(null); setLastConflict(null)
        try {
          await actions.saveBotMemory({ root, botId, action: 'decide', id, decision })
          await load(selected)
        } catch (error) {
          setFailure(error)
          const code = error && (error.code || (error.details && error.details.code))
          if (code === 'MEMORY_VERSION_CONFLICT' || error && error.status === 409) {
            setLastConflict({ code: code || 'MEMORY_VERSION_CONFLICT', proposalId: id, currentVersion: error.currentVersion ?? (error.details && error.details.currentVersion), message: String(error.message || '当前记忆已被修改，旧提案未写入。') })
          }
        } finally { setLoading(false) }
      }
      const doCreate = async () => {
        const path = newPath.trim()
        if (!path || !newSummary.trim()) return
        setLoading(true); setFailure(null)
        try {
          await actions.saveBotMemory({ root, botId, action: 'write', path, content: newContent, summary: newSummary.trim() })
          setNewPath(''); setNewSummary(''); setNewContent('')
          setSelected(path)
          await load(path)
        } catch (error) { setFailure(error) } finally { setLoading(false) }
      }
      // 面板本身以 human 身份操作：soul 仅人可写，所以人在面板里应当可编辑（旧实现误把 soul 设为只读）。
      const isSoul = selected === 'soul'

      return h('div', { className: 'wb-stack' },
        failure ? h(ErrorBanner, { t, error: failure, title: t('tabs.botmemory'), onRetry: () => load(selected) }) : null,
        lastConflict ? h('div', { className: 'wb-card', role: 'alert', 'data-memory-conflict': lastConflict.code },
          h('strong', null, '未保存：记忆已被其他窗口更新'),
          h('p', null, lastConflict.message + (lastConflict.currentVersion !== undefined ? ' 当前版本 v' + String(lastConflict.currentVersion) + '。' : '')),
          h('p', { className: 'wb-muted' }, '提案：' + String(lastConflict.proposalId || '') + '。请重新读取当前正文，确认差异后再提交新的提案；旧正文未被覆盖。'),
          h('button', { type: 'button', className: 'wb-btn', 'data-size': 'sm', onClick: () => { load(selected); load(null) } }, '重新读取当前正文')) : null,
        h('label', { className: 'wb-filter' },
          h('span', null, 'Bot ID'),
          bots.length > 0
            ? h('select', {
                className: 'wb-select', value: botId, 'aria-label': '选择记忆所属 Bot',
                onChange: (e) => switchBot(e.target.value),
              }, bots.map((b) => h('option', { key: b.id, value: b.id }, (b.displayName || b.id) + '（' + b.id + '）')))
            : h('input', {
                className: 'wb-input', value: botId,
                placeholder: '先在控制台注册 Bot，或直接输入 Bot ID',
                onChange: (e) => setBotId(e.target.value),
              }),
          h('button', { type: 'button', className: 'wb-btn', 'data-size': 'sm', onClick: () => load(null), disabled: loading || !botId },
            loading ? h(Spinner) : h(RefreshIcon), h('span', null, t('timeline.refresh')))),
        h('div', { className: 'wb-card' },
          h('h4', null, '新建记忆条目'),
          h('div', { className: 'wb-row' },
            h('input', { className: 'wb-input', value: newPath, placeholder: '路径（如 soul / core / notes/xxx）', onChange: (e) => setNewPath(e.target.value) }),
            h('input', { className: 'wb-input', value: newSummary, placeholder: '摘要（必填）', onChange: (e) => setNewSummary(e.target.value) })),
          h('textarea', { className: 'wb-textarea', rows: 4, value: newContent, placeholder: '正文内容', onChange: (e) => setNewContent(e.target.value) }),
          h('div', { className: 'wb-row' },
            h('button', { type: 'button', className: 'wb-btn', 'data-size': 'sm', onClick: doCreate, disabled: loading || !newPath.trim() || !newSummary.trim() }, '新建记忆'))),
        botId && entries.length === 0 && !loading ? h(EmptyState, { title: '该 Bot 暂无记忆条目' }) : null,
        h('div', { className: 'wb-columns' },
          h('div', { className: 'wb-column' },
            h('h4', null, '记忆文件'),
            entries.map((entry) => h('button', {
              key: entry.path, type: 'button',
              className: 'wb-list-row', 'data-active': selected === entry.path ? 'true' : 'false',
              onClick: () => openEntry(entry.path),
            }, h('span', null, entry.path), h('span', { className: 'wb-muted' }, ' v' + String(entry.currentVersion))))),
          h('div', { className: 'wb-column' },
            selected ? h('div', null,
              h('h4', null, selected + (isSoul ? '（仅人可写）' : '')),
              h('div', { className: 'wb-muted', 'data-memory-meta': 'current' }, '当前已保存：v' + String(current && current.version || '?') + ' · 修订 ' + String(current && current.entryRevision !== undefined ? current.entryRevision : '未知') + (current && current.archived ? ' · 已归档' : '') + (draftDirty ? ' · 草稿未保存' : '')),
              h('textarea', {
                className: 'wb-textarea', value: draft, rows: 14, 'aria-label': '记忆正文',
                onChange: (e) => { setDraft(e.target.value); setDraftDirty(true) },
              }),
              h('input', {
                className: 'wb-input', value: summary, placeholder: '本次修改摘要（必填）',
                onChange: (e) => setSummary(e.target.value),
              }),
              h('div', { className: 'wb-row' },
                h('button', { type: 'button', className: 'wb-btn', 'data-size': 'sm', onClick: doWrite, disabled: loading || !summary }, '写入新版本'),
                h('button', { type: 'button', className: 'wb-btn', 'data-size': 'sm', onClick: doArchive, disabled: loading }, '归档')),
              h('h5', null, '版本历史'),
              history.map((v) => h('div', { key: v.version, className: 'wb-list-row' },
                h('span', null, 'v' + String(v.version) + ' · ' + (v.summary || '')),
                h('span', { className: 'wb-muted' }, (v.actorKind || '') + ' · ' + (v.createdAt || '').slice(0, 16)),
                h('button', { type: 'button', className: 'wb-btn', 'data-size': 'sm', onClick: () => doRestore(v.version), disabled: loading }, '恢复'))) ) : null),
        ),
        proposals.length > 0 ? h('div', null,
          h('h4', null, '待审提案（' + String(proposals.length) + '）'),
          proposals.map((p) => {
            const rv = p.review || null
            const sources = rv && Array.isArray(rv.sources) ? rv.sources : (Array.isArray(p.sources) ? p.sources : [])
            const canReview = Boolean(rv && rv.canAccept === true && !rv.stale && !rv.expired)
            const sourceText = (item) => typeof item === 'string' ? item : [item && item.kind, item && item.id, item && item.version !== undefined ? '@v' + item.version : '', item && item.sha ? '#' + String(item.sha).slice(0, 12) : ''].filter(Boolean).join(' ') || '（未注明）'
            const pre = (label, value, marker) => h('div', null,
              h('div', { className: 'wb-muted' }, label),
              h('pre', { className: 'wb-event-raw', 'data-proposal-field': marker }, typeof value === 'string' && value ? value : '（无正文）'))
            return h('div', { key: p.id, className: 'wb-card', 'data-proposal-id': p.id },
              h('h5', null, String(p.path || '') + ' · ' + String(p.summary || '')),
              h('div', { className: 'wb-muted' }, '状态 ' + String(p.status || '') + ' · 基准版本 ' + String(p.baseVersion !== undefined ? p.baseVersion : (rv && rv.baseVersion !== undefined ? rv.baseVersion : '不可信/缺失')) + ' · 提议人 ' + String(rv && rv.proposer ? rv.proposer : (p.createdBy || p.actorId || '未知'))),
              rv ? h('div', { className: 'wb-muted' }, '风险：' + String(rv.risk || '未知') + ' · ' + (rv.needsHuman ? '需要人工审核' : '低风险仍需核对') + ' · 影响：' + String(rv.impact || '未说明')) : h('div', { className: 'wb-muted' }, '旧提案没有可验证的读取依据：仅预览，不能接受。'),
              rv && Array.isArray(rv.reasons) && rv.reasons.length ? h('div', { className: 'wb-muted', role: 'status' }, '需先处理：' + rv.reasons.join('、')) : null,
              rv ? h('div', null, pre('读取基准原文', rv.baseContent, 'base'), pre('当前正文', rv.currentContent !== undefined ? rv.currentContent : (current && current.content), 'current'), pre('拟议正文', rv.proposedContent !== undefined ? rv.proposedContent : (p.content || p.proposedContent), 'proposed')) : null,
              sources.length > 0 ? h('div', null, h('div', { className: 'wb-muted' }, '依据来源'), h('ul', null, sources.map((item, i) => h('li', { key: i }, sourceText(item))))) : null,
              rv && Array.isArray(rv.sourceIssues) && rv.sourceIssues.length ? h('div', { role: 'status' }, '来源问题：' + rv.sourceIssues.map((x) => typeof x === 'string' ? x : JSON.stringify(x)).join('；')) : null,
              h('div', { className: 'wb-row' },
                h('button', { type: 'button', className: 'wb-btn', 'data-size': 'sm', onClick: () => doDecide(p.id, 'accept'), disabled: loading || !canReview, title: canReview ? '' : '没有可靠基准、已归档/过期或不是待审状态，仅可预览' }, '接受提案'),
                h('button', { type: 'button', className: 'wb-btn', 'data-size': 'sm', onClick: () => doDecide(p.id, 'reject'), disabled: loading || !p.status || p.status !== 'pending' }, '拒绝提案')))
          })) : null,
      )
    }

    function TimelineTab(props) {
      const { t, actions, hub, norm, maps, root, lang } = props
      const [filters, setFilters] = React.useState({ category: 'all', role: 'all', stage: 'all' })
      const [extra, setExtra] = React.useState([])
      const [loading, setLoading] = React.useState(false)
      const [failure, setFailure] = React.useState(null)
      const events = React.useMemo(() => mergeEvents(norm.recentTimeline, extra), [norm.recentTimeline, extra])
      const filtered = React.useMemo(
        () => filterTimeline(events, filters, { stageBySlice: maps.stageBySlice }),
        [events, filters, maps],
      )
      const ordered = filtered.slice().sort((left, right) => Number(right.seq || 0) - Number(left.seq || 0))
      const roles = timelineRoleOptions(events)
      const stageOptions = timelineStageOptions(norm.stages)
      const refresh = async () => {
        if (!root) return
        setLoading(true)
        setFailure(null)
        try {
          const last = latestEvent(events)
          const after = last ? Number(last.seq) : undefined
          const data = await actions.loadTimeline(root, { after, limit: 200 })
          const fresh = data && Array.isArray(data.events) ? data.events : []
          setExtra((previous) => mergeEvents(previous, fresh))
          hub.refreshSnapshot(root, true)
        } catch (error) {
          setFailure(error)
        } finally {
          setLoading(false)
        }
      }
      const categorySelect = h('label', { className: 'wb-filter' },
        h('span', null, t('timeline.filterKinds')),
        h('select', {
          className: 'wb-select',
          value: filters.category,
          onChange: (event) => setFilters(Object.assign({}, filters, { category: event.target.value })),
        }, [{ value: 'all', label: t('timeline.all') }]
          .concat(EVENT_CATEGORY_ORDER.map((category) => ({ value: category, label: t(EVENT_CATEGORY_LABELS[category]) })))
          .map((option) => h('option', { key: option.value, value: option.value }, option.label))),
      )
      const roleSelect = h('label', { className: 'wb-filter' },
        h('span', null, t('timeline.filterRole')),
        h('select', {
          className: 'wb-select',
          value: filters.role,
          onChange: (event) => setFilters(Object.assign({}, filters, { role: event.target.value })),
        }, [{ value: 'all', label: t('timeline.all') }]
          .concat(roles.map((role) => ({ value: role, label: role })))
          .map((option) => h('option', { key: option.value, value: option.value }, option.label))),
      )
      const stageSelect = h('label', { className: 'wb-filter' },
        h('span', null, t('timeline.filterStage')),
        h('select', {
          className: 'wb-select',
          value: filters.stage,
          onChange: (event) => setFilters(Object.assign({}, filters, { stage: event.target.value })),
        }, [{ value: 'all', label: t('timeline.all') }]
          .concat(stageOptions)
          .map((option) => h('option', { key: option.value, value: option.value }, option.label))),
      )
      const recentEvents = ordered.slice(0, 200)
      return h('div', { className: 'wb-stack' },
        failure ? h(ErrorBanner, { t, error: failure, title: t('timeline.title'), onRetry: refresh }) : null,
        h('div', { className: 'wb-filters' },
          categorySelect,
          roleSelect,
          stageSelect,
          h('button', { type: 'button', className: 'wb-btn', 'data-size': 'sm', onClick: refresh, disabled: loading },
            loading ? h(Spinner) : h(RefreshIcon), h('span', null, t('timeline.refresh'))),
        ),
        h('div', { className: 'wb-timeline-count' },
          t('timeline.count', { count: events.length, shown: recentEvents.length })),
        events.length === 0
          ? h(EmptyState, { title: t('timeline.empty') })
          : recentEvents.length === 0
            ? h(EmptyState, { title: t('timeline.noMatch') })
            : h('ul', { className: 'wb-events' }, recentEvents.map((event) => h(EventRowItem, {
                key: String(event.seq), t, event, maps, lang,
              }))),
      )
    }

    /** Sidebar entry glyph (registered in sidebar.panellist under the panel key). */
    function WorkbenchIcon(props) {
      const t = pickT(props)
      const size = props && props.size ? props.size : 18
      const hub = props.hub || EMPTY_HUB
      const state = useHubState(hub)
      React.useEffect(() => {
        if (state.projects.phase === 'idle') hub.ensureProjects()
      }, [state.projects.phase, hub])
      const project = pickDefaultProject(state.projects.items, state.selectedRoot, props.runtime ? props.runtime.currentSessionCwd() : undefined)
      const pending = project ? pendingDecisionsOf(state, project) : 0
      return h('span', {
        className: 'wb-panel-glyph',
        style: { color: 'currentColor' },
        title: pending > 0 ? t('sidebar.pendingBadge', { count: pending }) : undefined,
      },
        h('span', { 'aria-hidden': 'true', style: { display: 'inline-flex' } }, h(ProjectIcon, { size })),
        pending > 0 ? h('span', { className: 'wb-glyph-badge', 'aria-hidden': 'true' }) : null,
      )
    }

    /**
     * sidebar.panellist.actions never gets a plain list row: its owner props feed a Menu, so the
     * plugin row renders inside the panel "More" menu. This seat is registered there; the sidebar
     * shows More only while this list is non-empty.
     */
    function PanelMoreMenuItem(props) {
      const t = pickT(props)
      const { hub, runtime } = props
      const state = useHubState(hub || EMPTY_HUB)
      React.useEffect(() => {
        if (hub && state.projects.phase === 'idle') hub.ensureProjects()
      }, [state.projects.phase, hub])
      const fallback = pickDefaultProject(state.projects.items, state.selectedRoot, runtime ? runtime.currentSessionCwd() : undefined)
      // 未初始化的项目没有可去的地方：这一行不出现，别让用户点了落空。
      const project = fallback && fallback.exists !== false && fallback.initialized !== false ? fallback : undefined
      if (!project) return null
      const pending = pendingDecisionsOf(state, project)
      const name = projectDisplayName(project)
      const label = pending > 0 ? t('sidebar.moreRowPending', { name, count: pending }) : t('sidebar.moreRow', { name })
      return h('button', {
        type: 'button',
        role: 'menuitem',
        className: 'wb-menu-item',
        onClick: () => {
          if (typeof props.onDismiss === 'function') props.onDismiss()
          runtime.openPanel()
        },
      }, h(ProjectIcon, { size: 14 }), h('span', null, label))
    }



    /** PM session header utilities: stage, current slice, pending decision count, back-to-project. */
    function PMSessionBadge(props) {
      const t = pickT(props)
      const { hub, runtime, sessionId } = props
      const context = useSessionProjectContext(hub, runtime, sessionId)
      if (!context.isPM) return null
      const snapshot = context.snapshot
      if (!snapshot) {
        return h('span', { className: 'wb-pm-badge' }, h('span', { className: 'wb-muted' }, t('badge.loading')))
      }
      const stage = currentStage(snapshot.stages, snapshot.project && snapshot.project.stage)
      const slice = currentSliceOf(snapshot, context.pm)
      const pending = snapshot.pendingDecisions.length
      return h('span', { className: 'wb-pm-badge', role: 'group', 'aria-label': t('badge.aria') },
        h(Badge, { tone: 'busy', className: 'wb-badge-label' },
          t('badge.stage', { stage: stageLabel(stage) || stageText(snapshot.project && snapshot.project.stage) || '—' })),
        slice
          ? h(Badge, { tone: 'neutral', className: 'wb-pm-slice' },
              t('badge.slice', { slice: slice.title || slice.key || '' }))
          : h(Badge, { tone: 'neutral', className: 'wb-pm-slice' }, t('badge.noSlice')),
        pending > 0 ? h(Badge, { tone: 'warn' }, t('badge.pending', { count: pending })) : null,
        h('button', {
          type: 'button', className: 'wb-btn', 'data-size': 'sm',
          title: t('badge.back'),
          onClick: () => runtime.openPanel(),
        }, t('badge.back')),
      )
    }

    /** PM composer dock: one-line project summary (active slices, pending decisions, latest event). */
    function PMComposerSummary(props) {
      const t = pickT(props)
      const { hub, runtime, actions, sessionId } = props
      const context = useSessionProjectContext(hub, runtime, sessionId)
      const [busy, setBusy] = React.useState(false)
      const [error, setError] = React.useState(null)
      // ADR-0005 §2.7：阶段一发出「请 PM 写交接」后，等 snapshot.handover.version 变大再进阶段二。
      const [pendingRotate, setPendingRotate] = React.useState(null)
      const handoverVersion = context.snapshot && context.snapshot.handover
        ? Number(context.snapshot.handover.version) || 0
        : 0
      React.useEffect(() => {
        if (!pendingRotate) return undefined
        if (handoverVersion > pendingRotate.base) {
          setPendingRotate(null)
          if (actions && typeof actions.completePmRotation === 'function') {
            actions.completePmRotation({ root: pendingRotate.root, workspaceId: pendingRotate.workspaceId })
              .catch((err) => setError(String(err && err.message ? err.message : err)))
          }
          return undefined
        }
        if (Date.now() >= pendingRotate.deadline) {
          setPendingRotate(null)
          setError(t('composer.rotateTimeout'))
          return undefined
        }
        const timer = setTimeout(() => setPendingRotate((current) => (current ? Object.assign({}, current) : null)), 1000)
        return () => clearTimeout(timer)
      }, [pendingRotate, handoverVersion])
      if (!context.isPM) return null
      const snapshot = context.snapshot
      if (!snapshot) return null
      // 2026-12-10：原来的「项目 · 阶段 · 活跃切片 · 待决策 · 最近事件」摘要已撤掉
      // （用户明确说不需要；这些数字在左侧树和概览页都有，塞在输入框上方只是占地方）。
      // composer 现在只回答两件当下的事：还有多少上下文、以及谁在用多少速率。
      // ADR-0005 §2.5：上下文压力报警。
      // Host 每步把「真实上下文 = 输入 + 缓存读写」记在内存里，随 /snapshot 回传；
      // 面板只负责把它变成颜色 —— 用户不用记 prompt，也不用自己盯 token 数。
      //
      // 只在这个会话**就是**当前绑定的 PM 时才显示按钮：isPM 对「已归档的旧 PM 会话」也成立
      // （它仍带 project-office preset），在那里面点按钮会去交接别人的项目、再造一个 PM。
      const boundToMe = Boolean(context.pm && context.pm.dshSessionId === sessionId)
      const pressure = boundToMe ? snapshot.pmPressure : null
      const pct = pressure && Number.isFinite(pressure.percent) ? Math.round(pressure.percent * 100) : null
      const level = pressure && typeof pressure.level === 'string' ? pressure.level : 'ok'
      const rotateLabel = pendingRotate
        ? t('composer.rotateWaiting')
        : busy
          ? t('composer.rotating')
        : pct === null
          ? t('composer.rotate')
          : t('composer.rotatePct', { pct })
      const onRotate = async function () {
        if (busy || pendingRotate || !actions || typeof actions.requestPmRotation !== 'function') return
        setBusy(true)
        setError(null)
        try {
          const result = await actions.requestPmRotation({ root: snapshot.root })
          if (result && result.delivered === false) {
            throw new Error(t('composer.rotateNoAgent', { reason: String((result && result.reason) || '-') }))
          }
          const base = result && result.handover && Number.isFinite(Number(result.handover.version)) ? Number(result.handover.version) : 0
          setPendingRotate({ base: base, deadline: Date.now() + ROTATE_WAIT_MS, root: snapshot.root, workspaceId: snapshot.workspaceId })
        } catch (err) {
          setError(String(err && err.message ? err.message : err))
        } finally {
          setBusy(false)
        }
      }
      // 2026-12-10（用户反馈）：composer 上那行「项目：X · 阶段 Y · 活跃切片 N · 待决策 M · 最近：Z」
      // 占地方又不回答任何当下问题 —— 阶段/切片在左侧树和概览里都有。撤掉它，
      // 换成「现在几个会话在跑、各自用什么渠道/模型、RPM/TPM 多少」。
      // 一行一条上游渠道：三个会话共用一份额度，所以按渠道看才知道会不会撞限速。
      const usageStripLabel = (rows, tt) => rows.count === 0
        ? tt('composer.channelNone')
        : rows.rows.map((row) => row.label0).join(' · ')
      const channels = channelUsageRows(context.snapshot && context.snapshot.channelUsage, t, { limit: 4 })
      const windowSeconds = context.snapshot && Number.isFinite(context.snapshot.usageWindowSeconds)
        ? context.snapshot.usageWindowSeconds
        : 60
      const usageTip = t('composer.channelTip', { seconds: String(windowSeconds) })
      const usageStrip = h('button', {
        type: 'button',
        className: 'wb-dock-summary',
        title: usageTip + '\n' + channels.rows.map(function (row) {
          const limitText = row.limitLabel || ''
          return row.label0 + limitText + (row.models.length > 0 ? '\n  ' + row.models.join(' / ') : '')
        }).join('\n'),
        'aria-label': usageStripLabel(channels, t),
        onClick: () => runtime.openPanel(),
      },
        h(ProjectIcon, { size: 13 }),
        channels.count === 0
          ? h('span', { className: 'wb-dock-text' }, t('composer.channelNone'))
          : channels.shown.map((row) => h('span', {
              key: row.key,
              className: 'wb-dock-chip',
              'data-tone': row.tone,
              title: row.label0,
            },
              row.short,
            )),
        channels.hidden > 0 ? h('span', { className: 'wb-dock-chip wb-muted' }, '+' + String(channels.hidden)) : null,
      )
      return h('div', { className: 'wb-dock-row' },
        usageStrip,
        boundToMe ? h('button', {
          type: 'button',
          className: 'wb-dock-rotate' + (level === 'critical' ? ' is-critical' : level === 'warn' ? ' is-warn' : ''),
          disabled: busy || Boolean(pendingRotate),
          title: t('composer.rotateTitle'),
          'aria-label': rotateLabel,
          onClick: onRotate,
        }, h(SwapIcon, { size: 12 }), h('span', null, rotateLabel)) : null,
        error ? h('span', { className: 'wb-dock-error', title: error }, error) : null,
      )
    }

    // ---------------------------------------------------------------------------------------------
    // Sidebar seats (方案 ①). Each seat renders one small decoration for a host Session row and
    // reads the derived hub.sessionIndex; none of them owns the list, its grouping, or its search.
    // ---------------------------------------------------------------------------------------------

    /** Subscribe to hub state and make sure the project list is loading; no snapshot side effects. */
    function useProjectIndex(hub) {
      const state = useHubState(hub)
      React.useEffect(() => {
        if (state.projects.phase === 'idle') hub.ensureProjects()
      }, [state.projects.phase, hub])
      return state.sessionIndex instanceof Map ? state.sessionIndex : EMPTY_INDEX
    }

    /**
     * One session's project context. The index only has a session once its project snapshot is
     * live, so before that the row's cwd (the same rule the PM badge uses) names the project —
     * that is what lets the first hover pull the snapshot in.
     */
    function useSessionIndexEntry(hub, runtime, sessionId) {
      const state = useHubState(hub)
      useSessionReactive(runtime)
      React.useEffect(() => {
        if (state.projects.phase === 'idle') hub.ensureProjects()
      }, [state.projects.phase, hub])
      const index = state.sessionIndex
      const entry = index instanceof Map && typeof sessionId === 'string' ? index.get(sessionId) : undefined
      let root = entry ? entry.root : undefined
      if (!root && runtime && typeof sessionId === 'string') {
        const summary = runtime.sessionSummary(sessionId)
        const project = resolveProjectForSession(state.projects.items, summary, sessionId, runtime)
        if (project && project.exists !== false && project.initialized !== false) root = project.root
      }
      // entry/project 是每次 publish 或每次调用重建的对象；effect 只依赖稳定的 root 字符串。
      React.useEffect(() => {
        if (!root) return undefined
        return hub.acquire(root)
      }, [root, hub])
      return { state, entry }
    }

    /**
     * Hold exactly the roots this seat needs (one SSE each — the sidebar shows one project, not the
     * registry). The effect depends on the joined key, a stable primitive, so a re-render does not
     * re-acquire; unmount releases every root it took.
     */
    function useRootsLive(hub, roots) {
      const key = (roots || []).join('\u0000')
      React.useEffect(() => {
        if (key === '') return undefined
        const releases = key.split('\u0000').map((root) => hub.acquire(root))
        return () => {
          for (const release of releases) release()
        }
      }, [key, hub])
    }

    /** sidebar.session.row.leading: the role initial of a project Session row. Nothing outside one. */
    function SessionRoleChip(props) {
      const t = pickT(props)
      const { hub, sessionId } = props
      const index = useProjectIndex(hub)
      const entry = typeof sessionId === 'string' ? index.get(sessionId) : undefined
      if (!entry) return null
      const glyph = roleInitial(entry.role, entry.kind)
      if (glyph === '') return null
      const label = entry.role || (entry.kind === PM_ROLE ? t('sessions.kind.pm') : t('sidebar.roleChip', { role: glyph }))
      return h('span', {
        className: 'wb-role-chip',
        'data-tone': roleTone(entry.kind),
        title: t('sidebar.roleChip', { role: label }),
        'aria-label': t('sidebar.roleChip', { role: label }),
      }, glyph)
    }

    /** sidebar.session.row.hover: project / stage / slice / pending decisions of that Session. */
    function SessionProjectHover(props) {
      const t = pickT(props)
      const { hub, runtime, sessionId } = props
      const { entry } = useSessionIndexEntry(hub, runtime, sessionId)
      if (!entry) return null
      const rows = [
        entry.projectName ? [t('sidebar.project'), entry.projectName] : null,
        entry.stage ? [t('sidebar.stage'), entry.stage] : null,
        entry.sliceTitle ? [t('sidebar.slice'), entry.sliceTitle] : null,
      ].filter((row) => row !== null)
      if (rows.length === 0) return null
      return h('div', { className: 'wb-hover-project', 'data-tone': entry.pendingDecisions > 0 ? 'warn' : undefined },
        rows.map(([key, value], position) => h('div', { className: 'wb-hover-project-row', key: key + ':' + String(position) },
          h('span', { className: 'wb-hover-project-key' }, key),
          h('span', { className: 'wb-hover-project-value', title: value }, value),
        )),
        entry.pendingDecisions > 0
          ? h('div', { className: 'wb-hover-project-row' },
              h('span', { className: 'wb-hover-project-key' }, t('sidebar.decisions')),
              h('span', { className: 'wb-hover-project-value' }, String(entry.pendingDecisions)))
          : null,
      )
    }

    /** sidebar.footer.action: one project status button at the sidebar foot (rail keeps the icon). */
    function SidebarProjectStatus(props) {
      const t = pickT(props)
      const { hub, runtime } = props
      const state = useHubState(hub)
      const wide = props.wide !== false
      React.useEffect(() => {
        if (state.projects.phase === 'idle') hub.ensureProjects()
      }, [state.projects.phase, hub])
      const project = React.useMemo(
        () => pickDefaultProject(state.projects.items, state.selectedRoot, runtime.currentSessionCwd()),
        [state.projects.items, state.selectedRoot, runtime],
      )
      const live = project && project.exists !== false && project.initialized !== false ? [project.root] : []
      useRootsLive(hub, live)
      if (!project || project.exists === false || project.initialized === false) return null
      const name = projectDisplayName(project)
      // project.stage 是 /projects 里的阶段记录对象（不是字符串），必须经 stageText 归一。
      const stage = stageText(project.stage)
      const pending = pendingDecisionsOf(state, project)
      const text = stage
        ? t('sidebar.status', { name, stage, count: pending })
        : t('sidebar.statusShort', { name, count: pending })
      return h('button', {
        type: 'button',
        className: 'wb-sidebar-status',
        title: text,
        'aria-label': t('sidebar.statusAria', { text }),
        onClick: () => runtime.openPanel(),
      },
        h(ProjectIcon, { size: 13 }),
        wide ? h('span', { className: 'wb-sidebar-status-text' }, text) : null,
      )
    }

    /** sidebar.session.row.trailing: one non-interactive slice marker (no buttons in that seat). */
    function SessionSliceMark(props) {
      const t = pickT(props)
      const { hub, sessionId } = props
      const index = useProjectIndex(hub)
      const entry = typeof sessionId === 'string' ? index.get(sessionId) : undefined
      if (!entry || !entry.sliceTitle) return null
      return h('span', {
        className: 'wb-slice-mark',
        title: t('sidebar.sliceMark', { slice: entry.sliceTitle }),
        'aria-hidden': 'true',
      }, h(SliceIcon, { size: 12 }))
    }

    /** sidebar.workspaces.session.row.action: the hover button that reveals this row's slice. */
    function SessionLocateButton(props) {
      const t = pickT(props)
      const { hub, runtime, sessionId } = props
      const { entry } = useSessionIndexEntry(hub, runtime, sessionId)
      if (!entry || !entry.sliceId) return null
      const label = t('sidebar.locate')
      return h('button', {
        type: 'button',
        className: 'wb-row-btn',
        title: label,
        'aria-label': entry.sliceTitle ? t('sidebar.locateSlice', { slice: entry.sliceTitle }) : label,
        onClick: () => runtime.openSlice(hub, entry.root, entry.sliceId),
      }, h(LocateIcon, { size: 14 }))
    }

    /**
     * sidebar.workspaces.session.menu.item: one project row in the Session "..." menu.
     * The slot contract is one `role="menuitem"` button per entry (the menu's keyboard walk
     * reads the DOM), so each row is its own registration and picks its action from `menuRow`
     * (supplied by the registration's inject face).
     */
    function SessionProjectMenuRow(props) {
      const t = pickT(props)
      const { hub, runtime, sessionId, menuRow } = props
      const { entry } = useSessionIndexEntry(hub, runtime, sessionId)
      // The slot hands the open-state pair down as a hook; dismiss after acting.
      const openState = typeof props.useMenuOpenState === 'function' ? props.useMenuOpenState() : undefined
      const dismiss = () => {
        if (Array.isArray(openState) && typeof openState[1] === 'function') openState[1](false)
      }
      if (!entry) return null
      if (menuRow === 'copy') {
        if (!entry.sliceTitle) return null
        return h('button', {
          type: 'button',
          role: 'menuitem',
          className: 'wb-menu-item',
          onClick: () => {
            dismiss()
            copyText(entry.sliceTitle)
          },
        }, h(CopyIcon, { size: 14 }), h('span', null, t('sidebar.copySlice')))
      }
      if (menuRow === 'locate') {
        if (!entry.sliceId) return null
        return h('button', {
          type: 'button',
          role: 'menuitem',
          className: 'wb-menu-item',
          title: entry.sliceTitle ? t('sidebar.locateSlice', { slice: entry.sliceTitle }) : t('sidebar.locate'),
          onClick: () => {
            dismiss()
            runtime.openSlice(hub, entry.root, entry.sliceId)
          },
        }, h(LocateIcon, { size: 14 }), h('span', null, t('sidebar.locate')))
      }
      return h('button', {
        type: 'button',
        role: 'menuitem',
        className: 'wb-menu-item',
        onClick: () => {
          dismiss()
          runtime.openPanel()
        },
      }, h(ProjectIcon, { size: 14 }), h('span', null, t('sidebar.openProject')))
    }

    // =============================================================================================
    // Plugin body: dictionaries, one hub/api/runtime per plugin instance, slot registrations.
    // =============================================================================================
    const inject = ['slots', 'locale', 'layout', 'uiWorkspace', 'sessions', 'workspaces']

    function apply(ctx) {
      ctx.effect(() => ctx.locale.register(NS, { zh: ZH, en: EN }), 'workbench: dictionaries')
      const t = ctx.locale.bind(NS)
      const api = createApi()
      const hub = createHub(api)
      const runtime = createRuntime(ctx)
      ctx.effect(() => () => hub.dispose(), 'workbench: dispose hub')

      const actions = {
        ensureProjects: () => hub.ensureProjects(),
        refresh: (root) => {
          hub.refreshProjects(true)
          if (root) hub.refreshSnapshot(root, true)
        },
        initProject: async (root) => {
          const result = await api.init(root)
          hub.refreshProjects(true)
          hub.refreshSnapshot(root, true)
          return result
        },
        // 顶部、消息、概览、会话与团队页都走这一个 PM 主会话流程。
        enterPM: (options) => openProjectPMFlow(api, hub, runtime, options),
        /**
         * ADR-0005 §2.7：一键「交接换人」= 两阶段。
         *
         * 为什么不让服务端直接生成交接：实测那样出来的模板「太简陋」——§1 用户硬约束、
         * §2 未兑现承诺、§4 依赖链、§5 已作废结论、§7 决策史、§8 已知坑、§10 不要做，
         * 这七节**项目库推不出来**，只有当前 PM 有上下文。所以：
         *   阶段一（requestPmRotation）：给当前 PM 发一条消息，让它用 session_rotate_pm 按 10 节模板写。
         *   阶段二（completePmRotation）：面板看到 handover.version 涨了之后，才建新会话 + 绑定 + 打开；
         *     旧 PM 在绑定的同一事务里让位，随后被真归档。
         */
        requestPmRotation: async (options) => {
          const settings = options || {}
          const root = settings.root
          if (typeof root !== 'string' || root === '') throw new Error('requestPmRotation: 缺少项目 root')
          return api.rotatePm({ root: root, action: 'request', note: settings.note })
        },
        completePmRotation: async (options) => {
          const settings = options || {}
          const root = settings.root
          const workspaceId = settings.workspaceId
          if (typeof root !== 'string' || root === '') throw new Error('completePmRotation: 缺少项目 root')
          if (typeof workspaceId !== 'string' || workspaceId === '') throw new Error('completePmRotation: 缺少 workspaceId')
          // 统一到 Bot 主会话协议：当前 Bot 不变，读取其主绑定做预期旧 ID，再安全创建新会话并原子归档旧会话。
          // 不再调用旧 POST /pm（它只理解 kind=pm，且非默认 PM 时必然冲突）。
          const data = await api.controlRoom(root)
          let snapshot = {}
          try { snapshot = await api.snapshot(root) || {} } catch { snapshot = {} }
          const current = projectPmState(data, snapshot)
          if (!current.ok) throw new ApiError('PM_ROTATION_STATE', '暂时无法确认当前在任 PM 的主对话，未创建或改动任何会话。请重新检查当前状态后再试。')
          if (!current.hasSession) throw new ApiError('PM_ROTATION_STATE', '当前 PM 还没有可轮换的主对话，未创建新会话。')
          const result = await openProjectPMFlow(api, hub, runtime, {
            root, workspaceId, botId: current.botId, snapshot,
            rebuild: true, forceRebuild: true, expectedDshSessionId: current.dshSessionId,
          })
          if (result && result.status === 'opened') return result
          if (result && result.status === 'provisioning') {
            throw new ApiError('PM_ROTATION_PENDING', '交接已写入；新主对话正在创建或等待确认，尚未切换。系统没有重复创建，请稍后重新检查当前状态。')
          }
          if (result && result.status === 'changed') {
            throw new ApiError('PM_ROTATION_CHANGED', '当前 PM 或主对话状态刚刚变化，未继续轮换。请重新检查后再试。')
          }
          throw new ApiError('PM_ROTATION_INCOMPLETE', '交接已写入，但还没有成功建立新的主对话；旧 PM 的主对话仍保留。请重新检查后再试。')
        },
        submitDecision: async (payload) => {
          const result = await api.decision(payload)
          if (payload && payload.root) hub.refreshSnapshot(payload.root, true)
          return result
        },
        // 导出补偿：阶段推进是人签的字，文件是可再生的派生物，两者解耦。
        replayExports: (payload) => api.replayExports(payload),
        // ADR-0007：项目指令增 / 改 / 关。写成功后刷新快照，L0 下一步就带新的。
        saveNote: async (payload) => {
          const result = await api.notes(payload)
          if (payload && payload.root) hub.refreshSnapshot(payload.root, true)
          return result
        },
        loadDoc: (root, id, version) => api.doc(root, id, version),
        loadSlice: (root, id) => api.slice(root, id),
        loadTimeline: (root, options) => api.timeline(root, options),
        // ADR-0009：Bot 记忆面板读写。
        loadBotMemory: (root, params) => api.botMemory(root, params),
        saveBotMemory: (payload) => api.botMemoryWrite(payload),
        // ADR-0009 §11：Control Room 数据与控制动作。
        loadControlRoom: (root) => api.controlRoom(root),
        loadAnomalies: (root, status) => api.anomalies(root, status),
        loadDeliveries: (root) => api.deliveries(root),
        controlAction: (payload) => api.control(payload),
        // Bot 主会话：先查绑定与宿主状态；只在从未绑定或用户显式确认重建时创建。
        openBotChat: (options) => openBotChatFlow(api, hub, runtime, options),
      }

      const injected = () => ({ hub, actions, runtime, fallbackT: t })

      ctx.slots.inject('main', () => ctx.slots.register({
        name: 'main',
        key: PANEL_KEY,
        locale: NS,
        inject: injected,
      }, WorkbenchPanel))

      // 图标席位要给 hub：owner props 只有 size/active，待决策角标得自己读状态。
      ctx.slots.inject('sidebar.panellist', () => ctx.slots.register({
        name: 'sidebar.panellist',
        id: PANEL_KEY,
        order: 6,
        locale: NS,
        label: () => t('panel.title'),
        inject: injected,
      }, WorkbenchIcon))

      ctx.slots.inject('conversation.session.header.utilities', () => ctx.slots.register({
        name: 'conversation.session.header.utilities',
        id: 'wb-pm-badge',
        order: 6,
        locale: NS,
        inject: (sessionId) => Object.assign(injected(), { sessionId }),
      }, PMSessionBadge))

      ctx.slots.inject('conversation.composer.dock', () => ctx.slots.register({
        name: 'conversation.composer.dock',
        id: 'wb-pm-summary',
        order: 10,
        locale: NS,
        inject: (sessionId) => Object.assign(injected(), { sessionId }),
      }, PMComposerSummary))

      // 方案 ① 的三个加法席位：官方 ui-workspace 仍然拥有 sidebar.workspaces 与它的子槽，
      // 我们只在「会话行前格 / 会话行悬停卡 / 侧栏底部」各加一个只读装饰。
      // 这三个槽都是 root 作用域，inject 不接收 sessionId；行的 sessionId 由渲染点的
      // ownerProps 传入（owner props 覆盖 inject 同名键）。
      ctx.slots.inject('sidebar.session.row.leading', () => ctx.slots.register({
        name: 'sidebar.session.row.leading',
        id: 'wb-role-chip',
        order: 10,
        locale: NS,
        inject: injected,
      }, SessionRoleChip))

      ctx.slots.inject('sidebar.session.row.hover', () => ctx.slots.register({
        name: 'sidebar.session.row.hover',
        id: 'wb-project-hover',
        order: 10,
        locale: NS,
        inject: injected,
      }, SessionProjectHover))

      ctx.slots.inject('sidebar.footer.action', () => ctx.slots.register({
        name: 'sidebar.footer.action',
        id: 'wb-project-status',
        order: 10,
        locale: NS,
        inject: injected,
      }, SidebarProjectStatus))

      // 会话行行尾：非交互小标记（官方规定这个格子只能放图标，不能放按钮）。
      ctx.slots.inject('sidebar.session.row.trailing', () => ctx.slots.register({
        name: 'sidebar.session.row.trailing',
        id: 'wb-slice-mark',
        order: 10,
        locale: NS,
        inject: injected,
      }, SessionSliceMark))

      // 会话行悬停按钮：「在项目中定位此切片」。
      ctx.slots.inject('sidebar.workspaces.session.row.action', () => ctx.slots.register({
        name: 'sidebar.workspaces.session.row.action',
        id: 'wb-locate',
        order: 300,
        locale: NS,
        inject: injected,
      }, SessionLocateButton))

      // 会话「…」菜单：三个独立条目（契约要求「一个条目 = 一个 role=menuitem 按钮」，
      // 菜单的键盘遍历读 DOM，所以不能在一个条目里塞三个按钮）。
      // owner 会注入 menuOpenState hook，渲染层包成 useMenuOpenState。
      for (const row of [{ id: 'wb-menu-open-project', order: 500, key: 'open' }, { id: 'wb-menu-locate', order: 520, key: 'locate' }, { id: 'wb-menu-copy-slice', order: 540, key: 'copy' }]) {
        ctx.slots.inject('sidebar.workspaces.session.menu.item', () => ctx.slots.register({
          name: 'sidebar.workspaces.session.menu.item',
          id: row.id,
          order: row.order,
          locale: NS,
          inject: () => Object.assign(injected(), { menuRow: row.key }),
        }, SessionProjectMenuRow))
      }

      // 全局面板「更多」菜单里一行：直达当前项目（带待决策数）。
      ctx.slots.inject('sidebar.panellist.actions', () => ctx.slots.register({
        name: 'sidebar.panellist.actions',
        id: 'wb-project-row',
        order: 100,
        locale: NS,
        inject: injected,
      }, PanelMoreMenuItem))
      // 注意：sidebar.toggle.badge 是 single 槽，官方 ui-settings-general 在那里挂「桌面更新/断连」
      // 指示器。往那里注册必然遮蔽它（shadowing 会静默杀掉官方能力），因此本项目**不占**该席位；
      // 折叠态（rail）的待决策提示由 sidebar.panellist 图标上的角标承担——那一排在 rail 里同样可见。
    }

    // Test seam for node self-tests: pure transforms, dictionaries and the render-only components.
    return {
      inject,
      apply,
      __pure: PURE,
      __dictionaries: { zh: ZH, en: EN },
      __components: {
        WorkbenchPanel, WorkNavigation, ControlTab, MessagesTab, BotSettingsForm, DispatchForm, DispatchOutcome, BotChatRecoveryNotice, PmEntryNotice, ProjectPulse, ErrorBanner, BotMemoryTab, PMSessionBadge, PMComposerSummary, WorkbenchIcon,
        SessionRoleChip, SessionProjectHover, SidebarProjectStatus,
        SessionSliceMark, SessionLocateButton, SessionProjectMenuRow,
        PanelMoreMenuItem, DecisionCard, DecisionsTab,
        OverviewTab, AttentionInbox, NodeDetail, StageList, TreeRow, EventRowItem, SessionsTab,
        DocumentsTab, DocumentPreview, DecisionCard, DecisionsTab, TimelineTab,
        BoardTab,
      },
    }












  },
})
