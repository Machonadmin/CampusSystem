import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { S3Bucket, storageBackend, storageBucket } from './bucket'

const ENV = { ...process.env }

beforeEach(() => {
  process.env.S3_BUCKET = 'test-bucket'
  process.env.S3_ACCESS_KEY_ID = 'AKID'
  process.env.S3_SECRET_ACCESS_KEY = 'SECRET'
  delete process.env.S3_ENDPOINT
})
afterEach(() => {
  process.env = { ...ENV }
  vi.unstubAllGlobals()
})

function mockFetch(handler: (req: Request) => Response) {
  const calls: Request[] = []
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const req = input instanceof Request ? input : new Request(input, init)
    calls.push(req)
    return handler(req)
  }))
  return calls
}

describe('storageBackend / storageBucket', () => {
  it('по умолчанию — Supabase, вызывает sb.storage.from(bucket)', () => {
    delete process.env.STORAGE_BACKEND
    const from = vi.fn(() => ({ marker: true }))
    const sb = { storage: { from } } as never
    expect(storageBackend()).toBe('supabase')
    expect(storageBucket(sb, 'documents')).toEqual({ marker: true })
    expect(from).toHaveBeenCalledWith('documents')
  })

  it('STORAGE_BACKEND=s3 — S3Bucket', () => {
    process.env.STORAGE_BACKEND = 's3'
    expect(storageBucket({} as never, 'documents')).toBeInstanceOf(S3Bucket)
  })

  it('s3 без ключей — явная ошибка', () => {
    delete process.env.S3_ACCESS_KEY_ID
    expect(() => new S3Bucket('documents')).toThrow(/S3_ACCESS_KEY_ID/)
  })
})

describe('S3Bucket', () => {
  it('upload кладёт объект под префиксом бакета', async () => {
    const calls = mockFetch(req => new Response(null, { status: req.method === 'HEAD' ? 404 : 200 }))
    const r = await new S3Bucket('documents').upload('a/b c.pdf', Buffer.from('x'), { contentType: 'application/pdf' })
    expect(r.error).toBeNull()
    expect(r.data).toEqual({ path: 'a/b c.pdf' })
    const put = calls.find(c => c.method === 'PUT')!
    expect(put.url).toBe('https://storage.yandexcloud.net/test-bucket/documents/a/b%20c.pdf')
    expect(put.headers.get('content-type')).toBe('application/pdf')
    expect(put.headers.get('authorization')).toMatch(/^AWS4-HMAC-SHA256 /)
  })

  it('upload без upsert не перезаписывает существующий файл', async () => {
    const calls = mockFetch(() => new Response(null, { status: 200 }))
    const r = await new S3Bucket('documents').upload('x.png', Buffer.from('x'))
    expect(r.error?.message).toMatch(/exists/)
    expect(calls.some(c => c.method === 'PUT')).toBe(false)
  })

  it('upload с upsert не проверяет существование', async () => {
    const calls = mockFetch(() => new Response(null, { status: 200 }))
    const r = await new S3Bucket('feedback').upload('x.png', Buffer.from('x'), { upsert: true })
    expect(r.error).toBeNull()
    expect(calls.map(c => c.method)).toEqual(['PUT'])
  })

  it('list возвращает имена файлов папки без пути и фильтрует search', async () => {
    const xml = `<?xml version="1.0"?><ListBucketResult>
      <Contents><Key>documents/sig/st1/a.png</Key></Contents>
      <Contents><Key>documents/sig/st1/b&amp;c.png</Key></Contents>
    </ListBucketResult>`
    const calls = mockFetch(() => new Response(xml, { status: 200 }))
    const all = await new S3Bucket('documents').list('sig/st1')
    expect(all.data).toEqual([{ name: 'a.png' }, { name: 'b&c.png' }])
    const u = new URL(calls[0].url)
    expect(u.searchParams.get('prefix')).toBe('documents/sig/st1/')
    expect(u.searchParams.get('delimiter')).toBe('/')
    const found = await new S3Bucket('documents').list('sig/st1', { search: 'b&c' })
    expect(found.data).toEqual([{ name: 'b&c.png' }])
  })

  it('remove игнорирует 404, но не другие ошибки', async () => {
    mockFetch(() => new Response(null, { status: 404 }))
    expect((await new S3Bucket('documents').remove(['gone.pdf'])).error).toBeNull()
    mockFetch(() => new Response(null, { status: 403 }))
    expect((await new S3Bucket('documents').remove(['x.pdf'])).error?.message).toMatch(/403/)
  })

  it('download возвращает Blob', async () => {
    mockFetch(() => new Response('hello', { status: 200 }))
    const r = await new S3Bucket('feedback').download('s.png')
    expect(await r.data!.text()).toBe('hello')
  })

  it('createSignedUrls — подписанные ссылки с заданным сроком', async () => {
    const r = await new S3Bucket('documents').createSignedUrls(['a.png', 'b/c.png'], 600)
    expect(r.error).toBeNull()
    expect(r.data!.map(d => d.path)).toEqual(['a.png', 'b/c.png'])
    for (const d of r.data!) {
      const u = new URL(d.signedUrl!)
      expect(u.host).toBe('storage.yandexcloud.net')
      expect(u.searchParams.get('X-Amz-Expires')).toBe('600')
      expect(u.searchParams.get('X-Amz-Signature')).toMatch(/^[0-9a-f]{64}$/)
    }
    expect(new URL(r.data![1].signedUrl!).pathname).toBe('/test-bucket/documents/b/c.png')
  })
})
