// 公共 CI 上没有 DSH 工具包，也必须覆盖实际的点击路径与选择回调。
import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { dateFolder, sessionsDirName } from '../lib/workspace.js'
import { button, confirm, fixture, FULL, items, MODERN, PNG } from './panel-fixture.js'

for (const surface of ['session.tab', 'chat.panel', 'features']) {
  for (const [version, profile] of [['v1', {}], ['v2', MODERN], ['compact', FULL]]) {
    for (const locale of ['zh-CN', 'en-US']) {
      test(`rendered controls: ${surface} / ${version} / ${locale}`, (t) => {
        const lang = (zh, en) => locale === 'zh-CN' ? zh : en
        const caps = { ...profile, locale }
        const modern = version !== 'v1'
        const scope = surface === 'features' ? {} : { sessionId: 'review' }
        const setup = ({ root, mkdir }) => {
          const home = mkdir('dsh')
          const saved = { DSH_HOME: process.env.DSH_HOME, DSH_WORKSPACE_ROOT: process.env.DSH_WORKSPACE_ROOT }
          t.after(() => {
            for (const [key, value] of Object.entries(saved)) {
              if (value === undefined) delete process.env[key]
              else process.env[key] = value
            }
          })
          process.env.DSH_HOME = home
          delete process.env.DSH_WORKSPACE_ROOT
          const workspaces = {
            current: { path: root, sessionIds: surface === 'session.tab' ? [scope.sessionId] : [] },
            other: { path: mkdir('other') },
          }
          const workspaceIds = scope.sessionId ? ['other', 'current'] : ['current', 'other']
          writeFileSync(join(mkdir('dsh/storages'), 'workspace.json'), JSON.stringify({ global: { workspaceIds }, tables: { workspaces } }))
          if (surface === 'chat.panel') mkdir(join('dsh/sessions', sessionsDirName(root), scope.sessionId))
        }
        const { temp, root, mkdir, put, view, click, row, tap } = fixture(t, { caps, scope, setup })
        const source = put('输入/有 空格.ts', 'export const value = 12')
        const archive = mkdir('work/archive')
        put('a.png', PNG)
        const first = view()
        assert.ok(JSON.stringify(first).includes(root))
        assert.equal(!!button(first, lang('上传文件', 'Upload')), modern)
        if (modern) tap(items(first, 'gallery')[0].action)
        else row('a.png')
        assert.match(JSON.stringify(view()), /asset:preview\//)
        click(lang('返回', 'Back'))
        row('输入')
        row('有 空格.ts')
        assert.equal(click(lang('复制路径', 'Copy path')).copy, '输入/有 空格.ts')
        assert.equal(click(lang('复制内容', 'Copy text')).copy, 'export const value = 12')
        for (const cancel of [true, false]) {
          click(lang('移动到…', 'Move to…'))
          row('archive')
          if (cancel) {
            click(lang('上一级', 'Up'))
            click(lang('取消', 'Cancel'))
            assert.ok(existsSync(source))
          } else click(lang('移动到这里', 'Move here'))
        }
        assert.ok(!existsSync(source))
        const dest = join(archive, '有 空格.ts')
        assert.equal(readFileSync(dest, 'utf8'), 'export const value = 12')
        row('有 空格.ts')
        const id = confirm(view())
        tap(id, { confirmed: false })
        assert.ok(existsSync(dest))
        tap(id, { confirmed: true })
        assert.ok(!existsSync(dest))
        tap(confirm(view()), { confirmed: true })
        assert.ok(!existsSync(archive))
        if (modern) {
          const pick = click(lang('上传文件', 'Upload'))
          const res = tap(pick.action, { status: 'selected', files: [{ handle: 'x', name: 'from-phone.txt', bytes: 5 }] })
          assert.ok(res.refresh)
          assert.equal(readFileSync(join(root, 'artifacts/uploads', dateFolder(), 'from-phone.txt'), 'utf8'), 'hello')
          row('from-phone.txt')
          assert.equal(click(lang('复制内容', 'Copy text')).copy, 'hello')
        }
        assert.ok(!existsSync(join(temp, 'other', 'artifacts')))
      })
    }
  }
}
