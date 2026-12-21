// 工具层装配（T4）：把 T1 领域模块 / T2 项目模块注入工具 spec，并注册到 ctx.tools。
import * as storeApi from '../store.js'
import * as docsApi from '../docs.js'
import * as leasesApi from '../leases.js'
import * as exporterApi from '../export.js'
import * as importerApi from '../import.js'
import * as projectApi from '../project.js'
import * as projectDefaults from '../project-defaults.js'
import * as indexerApi from '../indexer.js'
import * as checkersApi from '../checkers.js'
import * as scopeApi from '../scope.js'
import { registerToolDefinitions, createToolSpecs, toolCatalog, capToolOutput } from './register.js'
import { OBJECT_OUTPUT } from './spec-helpers.js'
import { registerMemoryTools } from './memory-tools.js'
import { resolveActor, isToolVisibleActor } from '../orchestration.js'

/** 组装工具依赖（测试可传入替身）。 */
export function createToolDeps(ctx, registry, bus) {
  return {
    ctx: ctx,
    registry: registry,
    bus: bus,
    store: storeApi,
    docs: docsApi,
    leases: leasesApi,
    exporter: exporterApi,
    importer: importerApi,
    project: projectApi,
    projectDefaults: projectDefaults,
    indexer: indexerApi,
    checkers: checkersApi,
    scope: scopeApi,
    // Bot 记忆工具注册所需的内部件；显式注入避免循环依赖。
    toolInternals: { OBJECT_OUTPUT, capToolOutput },
    orchestration: { resolveActor, isToolVisibleActor },
  }
}

/** 插件入口（index.js 调用）：注册全部项目工具。options 透传给 registerToolDefinitions（onFirstUse 等）。 */
export function registerTools(ctx, registry, bus, options = {}) {
  return registerToolDefinitions(ctx, createToolDeps(ctx, registry, bus), options)
}

/**
 * ADR-0009 §9.3：Bot 记忆工具单独注册（由 bundle 入口调用）。
 * 不并入 registerTools 的主清单，避免改变既有工具清单/可见性契约。
 * 执行时按会话 context.botId 与角色放行。
 */
export function registerBotMemoryTools(ctx, registry, bus) {
  return registerMemoryTools(ctx, createToolDeps(ctx, registry, bus))
}

export { createToolSpecs, toolCatalog, registerToolDefinitions }
