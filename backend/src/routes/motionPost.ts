import { Hono } from 'hono'
import { and, desc, eq, isNull } from 'drizzle-orm'
import { db, schema } from '../db/index.js'
import { success, badRequest } from '../utils/response.js'
import { toSnakeCase } from '../utils/transform.js'
import { exportMotionPost, listBgm } from '../services/motion-post.js'
import { logTaskStart, logTaskSuccess, logTaskError } from '../utils/task-logger.js'

const app = new Hono()

app.get('/bgm', (c) => success(c, { items: listBgm() }))

app.post('/episodes/:id/export', async (c) => {
  const episodeId = Number(c.req.param('id'))
  const body = await c.req.json().catch(() => ({}))
  try {
    logTaskStart('MotionPostAPI', 'export', { episodeId })
    const assetId = await exportMotionPost(episodeId, { bgmUrl: body?.bgm_url ?? null })
    logTaskSuccess('MotionPostAPI', 'export', { episodeId, assetId })
    return success(c, { asset_id: assetId, status: 'processing' })
  } catch (err: any) {
    logTaskError('MotionPostAPI', 'export', { episodeId, error: err.message })
    return badRequest(c, err.message)
  }
})

app.get('/episodes/:id/status', (c) => {
  const episodeId = Number(c.req.param('id'))
  const rows = db.select().from(schema.assets)
    .where(and(eq(schema.assets.episodeId, episodeId), eq(schema.assets.type, 'motion_post'), isNull(schema.assets.deletedAt)))
    .orderBy(desc(schema.assets.id))
    .all()
  const latest = rows[0]
  return success(c, latest ? toSnakeCase(latest) : null)
})

export default app
