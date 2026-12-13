import { AwsClient } from 'aws4fetch'
import type { SupabaseClient } from '@supabase/supabase-js'

/**
 * Единая точка работы с файлами (Supabase Storage ИЛИ S3-совместимое хранилище,
 * например Yandex Object Storage).
 *
 * Выбор — переменной окружения STORAGE_BACKEND:
 *   • не задана / 'supabase' — как раньше: sb.storage.from(bucket). Живой сайт
 *     ничего не замечает.
 *   • 's3' — все «бакеты» приложения (documents, feedback) лежат в ОДНОМ
 *     S3-бакете S3_BUCKET с префиксом `<bucket>/`. Ключи: S3_ACCESS_KEY_ID,
 *     S3_SECRET_ACCESS_KEY; адрес: S3_ENDPOINT (по умолчанию Yandex), регион
 *     S3_REGION (по умолчанию ru-central1).
 *
 * Возвращаемые значения повторяют форму Supabase ({ data, error }), поэтому
 * вызывающий код меняется только в одном месте: sb.storage.from(X) →
 * storageBucket(sb, X).
 */

export interface StorageError { message: string }
type Result<T> = { data: T; error: null } | { data: null; error: StorageError }
type Body = Buffer | Uint8Array | ArrayBuffer | Blob

export interface BucketApi {
  upload(path: string, body: Body, opts?: { contentType?: string; upsert?: boolean }): Promise<Result<{ path: string }>>
  remove(paths: string[]): Promise<Result<Array<{ name: string }>>>
  download(path: string): Promise<Result<Blob>>
  list(prefix?: string, opts?: { search?: string; limit?: number }): Promise<Result<Array<{ name: string }>>>
  createSignedUrl(path: string, expiresIn: number): Promise<Result<{ signedUrl: string }>>
  createSignedUrls(paths: string[], expiresIn: number): Promise<Result<Array<{ path: string; signedUrl: string | null; error: string | null }>>>
}

export function storageBackend(): 'supabase' | 's3' {
  return process.env.STORAGE_BACKEND === 's3' ? 's3' : 'supabase'
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export function storageBucket(sb: SupabaseClient<any, any, any>, bucket: string): BucketApi {
  if (storageBackend() === 'supabase') return sb.storage.from(bucket) as unknown as BucketApi
  return new S3Bucket(bucket)
}

const fail = (e: unknown): { data: null; error: StorageError } =>
  ({ data: null, error: { message: e instanceof Error ? e.message : String(e) } })

function encodeKey(key: string): string {
  return key.split('/').map(encodeURIComponent).join('/')
}

async function toBytes(body: Body): Promise<Uint8Array> {
  if (body instanceof Uint8Array) return body
  if (body instanceof ArrayBuffer) return new Uint8Array(body)
  return new Uint8Array(await (body as Blob).arrayBuffer())
}

export class S3Bucket implements BucketApi {
  private readonly client: AwsClient
  private readonly base: string

  constructor(private readonly prefix: string) {
    const accessKeyId = process.env.S3_ACCESS_KEY_ID
    const secretAccessKey = process.env.S3_SECRET_ACCESS_KEY
    const bucket = process.env.S3_BUCKET
    if (!accessKeyId || !secretAccessKey || !bucket) {
      throw new Error('STORAGE_BACKEND=s3 requires S3_BUCKET, S3_ACCESS_KEY_ID, S3_SECRET_ACCESS_KEY')
    }
    const endpoint = (process.env.S3_ENDPOINT ?? 'https://storage.yandexcloud.net').replace(/\/+$/, '')
    this.client = new AwsClient({
      accessKeyId, secretAccessKey, service: 's3', region: process.env.S3_REGION ?? 'ru-central1',
    })
    this.base = `${endpoint}/${bucket}`
  }

  private key(path: string): string {
    return `${this.prefix}/${path.replace(/^\/+/, '')}`
  }

  private url(path: string): string {
    return `${this.base}/${encodeKey(this.key(path))}`
  }

  async upload(path: string, body: Body, opts: { contentType?: string; upsert?: boolean } = {}) {
    try {
      if (!opts.upsert) {
        const head = await this.client.fetch(this.url(path), { method: 'HEAD' })
        if (head.ok) return fail(new Error('The resource already exists'))
      }
      const bytes = await toBytes(body)
      const res = await this.client.fetch(this.url(path), {
        method: 'PUT',
        body: bytes as BodyInit,
        headers: { 'content-type': opts.contentType ?? 'application/octet-stream' },
      })
      if (!res.ok) return fail(new Error(`upload failed: ${res.status}`))
      return { data: { path }, error: null } as const
    } catch (e) { return fail(e) }
  }

  async remove(paths: string[]) {
    try {
      for (const p of paths) {
        const res = await this.client.fetch(this.url(p), { method: 'DELETE' })
        if (!res.ok && res.status !== 404) return fail(new Error(`remove failed: ${res.status}`))
      }
      return { data: paths.map(name => ({ name })), error: null } as const
    } catch (e) { return fail(e) }
  }

  async download(path: string) {
    try {
      const res = await this.client.fetch(this.url(path))
      if (!res.ok) return fail(new Error(`download failed: ${res.status}`))
      return { data: await res.blob(), error: null } as const
    } catch (e) { return fail(e) }
  }

  /** Как Supabase list(folder): только непосредственные файлы папки, name — без пути. */
  async list(prefix = '', opts: { search?: string; limit?: number } = {}) {
    try {
      const folder = this.key(prefix).replace(/\/+$/, '') + '/'
      const u = new URL(this.base)
      u.searchParams.set('list-type', '2')
      u.searchParams.set('prefix', folder)
      u.searchParams.set('delimiter', '/')
      u.searchParams.set('max-keys', String(opts.limit ?? 1000))
      const res = await this.client.fetch(u.toString())
      if (!res.ok) return fail(new Error(`list failed: ${res.status}`))
      const xml = await res.text()
      let names = [...xml.matchAll(/<Key>([^<]*)<\/Key>/g)]
        .map(m => decodeXml(m[1]).slice(folder.length))
        .filter(n => n.length > 0)
      if (opts.search) names = names.filter(n => n.includes(opts.search as string))
      return { data: names.map(name => ({ name })), error: null } as const
    } catch (e) { return fail(e) }
  }

  async createSignedUrl(path: string, expiresIn: number) {
    try {
      const u = new URL(this.url(path))
      u.searchParams.set('X-Amz-Expires', String(Math.max(1, Math.floor(expiresIn))))
      const signed = await this.client.sign(u.toString(), { method: 'GET', aws: { signQuery: true } })
      return { data: { signedUrl: signed.url }, error: null } as const
    } catch (e) { return fail(e) }
  }

  async createSignedUrls(paths: string[], expiresIn: number) {
    const out: Array<{ path: string; signedUrl: string | null; error: string | null }> = []
    for (const path of paths) {
      const r = await this.createSignedUrl(path, expiresIn)
      out.push({ path, signedUrl: r.data?.signedUrl ?? null, error: r.error?.message ?? null })
    }
    return { data: out, error: null } as const
  }
}

function decodeXml(s: string): string {
  return s.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&amp;/g, '&')
}
