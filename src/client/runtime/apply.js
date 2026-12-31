    // ------------------------------------------------------------------ apply

    var inject = ['slots', 'configForms', 'locale']

    function apply(ctx) {
      upsertStyle(FORM_STYLE_ID, FORM_CSS)
      upsertStyle(DEPTH_STYLE_ID, DEPTH_CSS)
      globalThis.dshI18nBind(ctx)

      // ---- component A: DOM engine, driven by its settings namespace.
      var engine = createEngine()
      var mirror = null
      try {
        mirror = ctx.configForms.describe()
      } catch (error) {
        mirror = null
      }

      function syncRenderer() {
        var read = readNamespace(ctx, NS_RENDERER, RENDERER_DEFAULTS)
        engine.setConfig({
          lines: num(read.value.lines, RENDERER_DEFAULTS.lines, 1, 20),
          collapseMs: num(read.value.collapseMs, RENDERER_DEFAULTS.collapseMs, 0, 2000),
          autoOpen: read.value.autoOpen !== false,
          showTime: read.value.showTime !== false,
          followMs: num(read.value.followMs, RENDERER_DEFAULTS.followMs, 0, 2000),
        })
        // The row switch is the component switch: when the Host stops serving
        // the namespace, its Loader entry is off, and so is the behaviour.
        if (read.served) engine.start()
        else engine.stop()
      }

      // ---- component B: the shipped 推理等级 row, rewritten as a slider.
      var patcher = createDepthPatcher()

      // ---- component C: up-arrow recall of this session's user messages.
      var history = createComposerHistory()

      // ---- component D: LRU ordering of the workspace groups. The engine is
      // created behind its own injection (it needs the workspaces/sessions
      // stores + remote.workspace) and stored here so syncLru can gate it.
      var lruEngine = null

      // ---- component E: completion / needs-attention alerts. Pure client — it
      // reads the viewed session's durable log through the always-on session
      // registry, so it needs no extra injection; the four toggles gate the
      // synthesized chime + system toast.
      var notifyEngine = createNotify()

      // ---- component I: chat visualization (```svg / ```mermaid fences →
      // diagrams). Pure client DOM enhancement — no extra ctx services — the
      // mermaid runtime arrives lazily through the client-modules chunk
      // protocol, so nothing heavy loads until a mermaid block actually shows.
      var visualizeEngine = createVisualize()

      function syncDepth() {
        var read = readNamespace(ctx, NS_DEPTH, DEPTH_DEFAULTS)
        depthConfigStore.set({
          showInComposer: read.value.showInComposer !== false,
          palette: DEPTH_PALETTES[read.value.palette] === undefined ? DEPTH_DEFAULTS.palette : read.value.palette,
          labels: read.value.labels !== false,
        })
        // Same rule as component A: no served namespace, no behaviour.
        if (read.served && read.value.showInComposer !== false) patcher.start()
        else patcher.stop()
      }

      function syncHistory() {
        var read = readNamespace(ctx, NS_HISTORY, HISTORY_DEFAULTS)
        history.setConfig({ enabled: read.served && read.value.enabled !== false })
      }

      function syncLru() {
        if (!lruEngine) return
        var read = readNamespace(ctx, NS_LRU, LRU_DEFAULTS)
        lruEngine.setConfig({
          enabled: read.served && read.value.enabled !== false,
          // 子智能体目录 LRU 是独立子开关（默认关），但同受行开关总闸约束。
          subagent: read.served && read.value.subagent === true,
        })
      }

      function syncNotify() {
        var read = readNamespace(ctx, NS_NOTIFY, NOTIFY_DEFAULTS)
        notifyEngine.setConfig({
          completeSound: read.served && read.value.completeSound === true,
          completeNotify: read.served && read.value.completeNotify === true,
          attentionSound: read.served && read.value.attentionSound === true,
          attentionNotify: read.served && read.value.attentionNotify === true,
        })
      }

      function syncVisualize() {
        var read = readNamespace(ctx, NS_VISUALIZE, VISUALIZE_DEFAULTS)
        visualizeEngine.setConfig({
          svg: read.served && read.value.svg !== false,
          mermaid: read.served && read.value.mermaid !== false,
        })
      }

      function syncAll() {
        syncRenderer()
        syncDepth()
        syncHistory()
        syncLru()
        syncNotify()
        syncVisualize()
        applyTimerActive(ctx)
      }

      ctx.effect(
        function () {
          if (mirror !== null && typeof mirror.subscribe === 'function') {
            var off = mirror.subscribe(syncAll)
            return function () {
              off()
            }
          }
          return function () {}
        },
        'dsh-polish: settings watch',
      )
      ctx.effect(
        function () {
          syncAll()
          history.start()
          notifyEngine.start()
          return function () {
            engine.stop()
            patcher.stop()
            history.stop()
            notifyEngine.stop()
            visualizeEngine.stop()
          }
        },
        'dsh-polish: thinking renderer',
      )

      // No chat registration, stylesheet, or transport while this row is off.
      ctx.effect(
        function () {
          return ctx.configForms.whileServed([NS_INTELLIGENT_UI], function () {
            var slot = 'conversation.chat.turnTail'
            var Tail = makeIntelligentUiTail(ctx)
            var off = ctx.slots.inject(slot, function () {
              return ctx.slots.register({ name: slot, id: NS_INTELLIGENT_UI, order: 30 }, Tail)
            })
            var style = upsertStyle('dsh-polish-intelligent-ui-style', INTELLIGENT_UI_CSS)
            return function () {
              if (typeof off === 'function') off()
              if (style) style.remove()
            }
          })
        },
        'dsh-polish: intelligent UI completed turns',
      )

      // ---- component B needs the session Remote namespace for its writes, so
      // it lives behind its own injection: a deployment without `remote.session`
      // loses the slider only, never component A.
      ctx.inject(['remote', 'remote.session'], function (child) {
        // Always-on session capture: records the viewed session's Remote for
        // session-aware features (the thinking-time engine). Not gated by any
        // component row, so it is present whenever the parent dsh-polish row is
        // live — the time engine works even when composer-history is off.
        child.effect(
          function () {
            return child.slots.inject('conversation.input.right', function () {
              return child.slots.register(
                { name: 'conversation.input.right', id: 'dsh-polish:session-capture', order: 10 },
                makeSessionCapture(child),
              )
            })
          },
          'dsh-polish: session capture',
        )

        child.effect(
          function () {
            return child.configForms.whileServed([NS_DEPTH], function () {
              return child.slots.inject('conversation.input.right', function () {
                return child.slots.register(
                  { name: 'conversation.input.right', id: 'dsh-polish:thinking-depth', order: 40 },
                  makeSessionContext(child),
                )
              })
            })
          },
          'dsh-polish: thinking depth control',
        )

        // Component C: a hidden anchor per session, so the focused input can
        // find its session and read `remote.session.events` (formerly `page`).
        // Mounted unconditionally (exactly like the always-on session-capture
        // above) so the anchor + registry always exist. The anchor itself is inert
        // — the actual recall behaviour is still gated by the row's served state
        // via history.setConfig({ enabled }), so the component stays toggleable.
        child.effect(
          function () {
            return child.slots.inject('conversation.input.right', function () {
              return child.slots.register(
                { name: 'conversation.input.right', id: 'dsh-polish:composer-history', order: 50 },
                makeHistorySession(child, history),
              )
            })
          },
          'dsh-polish: composer history control',
        )

        // Component K (client half): per-(session, model) effort memory. It
        // watches the durable modelSelection projection of the mounted session
        // and answers the two spec moments with the selector's own calls —
        // save on effort change (immediate config write), restore on model
        // change (selectModel with the remembered effort, parked until the
        // running turn ends so a loop is never retargeted from the inside).
        // Gated by the keep-effort row switch (whileServed).
        child.effect(
          function () {
            return child.configForms.whileServed([NS_KEEP_EFFORT], function () {
              return child.slots.inject('conversation.input.right', function () {
                return child.slots.register(
                  { name: 'conversation.input.right', id: 'dsh-polish:keep-effort', order: 60 },
                  makeEffortKeeper(child),
                )
              })
            })
          },
          'dsh-polish: keep effort sync',
        )

        // 0.4.79: component M（会话瘦身）移入本注入块——页面新增
        // remote.models.catalog()（旧版 session.modelCatalog）读取（compact 模型下拉的数据源，
        // 与输入框模型选择器同一远程契约）。部署没有 remote.session 时
        // 整个瘦身页缺席（此前页面仍渲染但模型只能手填；此部署有该服务）。
        child.effect(
          function () {
            return child.configForms.whileServed([NS_SESSION_SLIM], function () {
              return child.slots.inject('settings.section', function () {
                return child.slots.register(
                  { name: 'settings.section', id: 'session-slim', order: 30, label: function () { return t('slim.section') } },
                  makeSessionSlimSettingsPage(child),
                )
              })
            })
          },
          'dsh-polish: session slim settings section',
        )
      })

      // 0.4.99：session-slim 的 mainView handoff 必须独立于设置页挂载。设置页
      // 可能正是在旧主会话归档时被 shell 卸载；后台 watcher 仍要把 replacement
      // 接管为 main，才能让 settings shell 不把这次短暂切换当成 onboarding。
      ctx.inject(['sessions', 'uiWorkspace', 'configForms'], function (child) {
        child.effect(
          function () {
            return child.configForms.whileServed([NS_SESSION_SLIM], function () {
              return startSessionSlimBackground(child)
            })
          },
          'dsh-polish: session slim main handoff',
        )
      })

      // 1.0.0：重装/HMR 后主动重新拉取一次权威 session catalog。
      // DSH Client 的初次 catalog 拉取可能早于 Host 的 persistence/workspace
      // 恢复完成；如果第一次 list 在这个窗口失败，workspace 仍有 sessionIds，
      // 但 sessions.list.byId 没有对应 summary，sidebar 会把这些成员全部省略。
      // 这是只读刷新，不恢复 Agent、不改 session 日志，也不改变 workspace 归属。
      ctx.inject(['sessions', 'timer'], function (child) {
        child.effect(
          function () {
            if (!child.timer || typeof child.timer.timeout !== 'function') return
            var stopped = false
            function refreshCatalog() {
              if (stopped || !child.sessions || typeof child.sessions.refresh !== 'function') return
              try {
                var result = child.sessions.refresh()
                if (result && typeof result.catch === 'function') result.catch(function () {})
              } catch (error) {}
            }
            var dispose = child.timer.timeout(refreshCatalog, 1500)
            return function () {
              stopped = true
              try {
                if (typeof dispose === 'function') dispose()
              } catch (error) {}
            }
          },
          'dsh-polish: refresh session catalog after startup',
        )
      })

      // ---- timer clock: the most robust data channel. A fresh remote read of
      // the whole settings document every 1.5s (remote.settings.describe() —
      // the same call DSH's own settings mirror makes to reach the Host), which
      // bypasses the "did the event get forwarded / did the local mirror
      // subscription fire" uncertainty that left the icon blank. Gated behind its
      // own injection: a deployment without remote.settings simply has no clock.
      ctx.inject(['remote', 'remote.settings'], function (child) {
        child.effect(
          function () {
            return startTimerPoll(child.remote.settings)
          },
          'dsh-polish: timer settings poll',
        )
      })

      // ---- component F: 切换会话模式（「...」菜单）。需要 remote.agentPresets
      // （列预设）+ remote.settings（写 request / 读 result），所以放在自己的
      // 注入后面；部署没有这些 remote 命名空间就只是没有这个菜单。菜单项只在
      // 本行 served（行开关开）时出现（whileServed），行关则消失。
      ctx.inject(['remote', 'remote.agentPresets', 'remote.settings'], function (child) {
        child.effect(
          function () {
            return child.configForms.whileServed([NS_MODE_SWITCH], function () {
              return child.slots.inject('sidebar.workspaces.session.menu.item', function () {
                return child.slots.register(
                  {
                    name: 'sidebar.workspaces.session.menu.item',
                    id: 'dsh-polish:mode-switch',
                    order: 500,
                  },
                  makeModeSwitchMenu(child),
                )
              })
            })
          },
          'dsh-polish: mode switch menu',
        )
        child.effect(
          function () {
            return startModeSwitchResultPoll(child.remote.settings)
          },
          'dsh-polish: mode switch result poll',
        )
      })

      // ---- literal `$skill` picker. Typing either currency glyph never mutates
      // the draft; choosing a listed item (Tab / Enter / click) immediately
      // expands the token into the literal markdown reference [name](path).
      // configForms joins the child for the 0.4.62 diag sink (the Tab-select
      // forensics record into the keep-effort row's diagnostics).
      ctx.inject(['remote', 'remote.settings', 'configForms'], function (child) {
        child.effect(
          function () {
            return startSkillCatalogPoll(child.remote.settings)
          },
          'dsh-polish: skill catalog poll',
        )
        child.effect(
          function () {
            return child.slots.inject('conversation.input.overlay', function () {
              return child.slots.register(
                { name: 'conversation.input.overlay', id: 'dsh-polish:skill-mention-picker', order: 10 },
                makeSkillMentionPicker(child),
              )
            })
          },
          'dsh-polish: skill mention picker',
        )
      })

      // ---- component D: LRU ordering of the workspace groups. It needs the
      // workspaces/sessions stores and remote.workspace, so it sits behind its
      // own injection; a deployment without them simply leaves the list in
      // DSH's default order.
      ctx.inject(
        ['workspaces', 'sessions'],
        function (child) {
          child.effect(
            function () {
              lruEngine = createWorkspaceLru(child.workspaces, child.sessions)
              syncLru()
              lruEngine.start()
              return function () {
                lruEngine.stop()
                lruEngine = null
              }
            },
            'dsh-polish: workspace LRU order',
          )
        },
      )

      // ---- per-row configuration pages on the Plugins page.
      ctx.effect(
        function () {
          return ctx.slots.inject('plugins.row.config', function () {
            return ctx.slots.register({ name: 'plugins.row.config', key: ROW_KEY_RENDERER }, RendererPage)
          })
        },
        'dsh-polish: thinking renderer config page',
      )
      ctx.effect(
        function () {
          return ctx.slots.inject('plugins.row.config', function () {
            return ctx.slots.register({ name: 'plugins.row.config', key: ROW_KEY_DEPTH }, DepthPage)
          })
        },
        'dsh-polish: thinking depth config page',
      )
      ctx.effect(
        function () {
          return ctx.slots.inject('plugins.row.config', function () {
            return ctx.slots.register({ name: 'plugins.row.config', key: ROW_KEY_HISTORY }, HistoryPage)
          })
        },
        'dsh-polish: composer history config page',
      )
      ctx.effect(
        function () {
          return ctx.slots.inject('plugins.row.config', function () {
            return ctx.slots.register({ name: 'plugins.row.config', key: ROW_KEY_SKILL }, SkillPage)
          })
        },
        'dsh-polish: skill loader config page',
      )
      ctx.effect(
        function () {
          return ctx.slots.inject('plugins.row.config', function () {
            return ctx.slots.register({ name: 'plugins.row.config', key: ROW_KEY_LRU }, LruPage)
          })
        },
        'dsh-polish: workspace LRU config page',
      )
      ctx.effect(
        function () {
          return ctx.slots.inject('plugins.row.config', function () {
            return ctx.slots.register({ name: 'plugins.row.config', key: ROW_KEY_SHELL_LOCAL }, ShellLocalPage)
          })
        },
        'dsh-polish: shell local config page',
      )
      ctx.effect(
        function () {
          return ctx.slots.inject('plugins.row.config', function () {
            return ctx.slots.register({ name: 'plugins.row.config', key: ROW_KEY_TIMER }, TimerPage)
          })
        },
        'dsh-polish: timer config page',
      )
      // 计时行首时钟：往会话行的 LEADING 插槽注册时钟。该插槽只在会话空闲
      // （非进行中/待审批/有完成未读）时由 DSH 渲染，所以这里出现的时钟
      // 恰好只覆盖「空闲且有活动计时器」的情形，进行中等状态不受影响。
      // 活动会话集合来自 host 的 volatile 设置 activeTimerSessionIds。
      ctx.effect(
        function () {
          return ctx.slots.inject('sidebar.session.row.leading', function () {
            return ctx.slots.register(
              { name: 'sidebar.session.row.leading', id: 'dsh-polish:timer-icon', order: 100 },
              makeTimerLeadingIcon(timerActiveStore),
            )
          })
        },
        'dsh-polish: timer row clock',
      )
      ctx.effect(
        function () {
          return ctx.slots.inject('plugins.row.config', function () {
            return ctx.slots.register({ name: 'plugins.row.config', key: ROW_KEY_NOTIFY }, NotifyPage)
          })
        },
        'dsh-polish: notify config page',
      )
      ctx.effect(
        function () {
          return ctx.slots.inject('plugins.row.config', function () {
            return ctx.slots.register({ name: 'plugins.row.config', key: ROW_KEY_VISUALIZE }, VisualizePage)
          })
        },
        'dsh-polish: visualize config page',
      )
      ctx.effect(
        function () {
          return ctx.slots.inject('plugins.row.config', function () {
            return ctx.slots.register({ name: 'plugins.row.config', key: ROW_KEY_COMPACT_MODEL }, makeCompactModelPage(ctx))
          })
        },
        'dsh-polish: compact-model config page',
      )

      // ---- component: Better Model Config. The row page is the kill switch;
      // the feature itself extends the OFFICIAL Models page in place: the
      // provider-card slot carries ONLY a display:none route anchor, so the
      // page before a model row is expanded is pixel-identical to the official
      // one (1.4.15). Everything visible — protocol select, reference facts,
      // fill defaults and the /v1 guard — is attached inside each model's
      // expanded "模型选项" panel, the official model form and the only spot
      // the page exposes for them. The attachment is idempotent (one strip per
      // panel, diffed writes), so a rescan cannot re-trigger itself; the
      // 1.4.11 rebuild loop was the reported jitter.
      // Present only while the Host serves the component's own namespace (its row
      // is enabled). 1.4.35: it used to watch [llm-pi-ai, own], and the official
      // helper fires when ANY listed namespace is served, so disabling the row
      // changed nothing. On unregister the poll, strips and stylesheet go too.
      ctx.effect(
        function () {
          return ctx.slots.inject('plugins.row.config', function () {
            return ctx.slots.register({ name: 'plugins.row.config', key: ROW_KEY_BMC }, BetterModelConfigPage)
          })
        },
        'dsh-polish: better-model-config config page',
      )
      ctx.effect(
        function () {
          return ctx.configForms.whileServed([NS_BMC], function () {
            var patcher = getBmcPatcher(ctx)
            patcher.start()
            var off = ctx.slots.inject('settings.models.provider-card', function () {
              return ctx.slots.register({ name: 'settings.models.provider-card', key: NS_PI_AI }, makeBmcRouteCard(ctx, patcher))
            })
            return function () {
              if (typeof off === 'function') off()
              patcher.stop()
            }
          })
        },
        'dsh-polish: better-model-config official page extension',
      )

      // ---- component J: custom system prompts. The row page is the live
      // kill switch (enabled); the real editor lives under Settings →
      // 提示词设置, registered only while the Host serves the namespace.
      ctx.effect(
        function () {
          return ctx.slots.inject('plugins.row.config', function () {
            return ctx.slots.register({ name: 'plugins.row.config', key: ROW_KEY_PROMPTS }, makePromptsRowPage(ctx))
          })
        },
        'dsh-polish: prompts config page',
      )
      ctx.effect(
        function () {
          return ctx.configForms.whileServed([NS_PROMPTS], function () {
            return ctx.slots.inject('settings.section', function () {
              return ctx.slots.register(
                { name: 'settings.section', id: 'prompts', order: 25, label: function () { return t('prompts.section') } },
                makePromptsSettingsPage(ctx),
              )
            })
          })
        },
        'dsh-polish: prompts settings section',
      )
    }

    exports.name = 'dsh-polish'
    exports.apply = apply
    exports.inject = inject
    // Test seam: the Better Model Config patcher singleton (harness only).
    exports.__bmcForTest = { getBmcPatcher: getBmcPatcher }
    return module.exports
  },
})
