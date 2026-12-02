// 结构性重载仅因插件锁定 zod 4.4.3，而 rc.5 的 storage-domain 类型使用 zod 4.6.6，
// 两版类型不互通。待两条依赖的 zod 版本统一后删除本文件。
import type { DomainTableSpec } from '@deepseek-ai/dsh-storage-domain'

declare module '@deepseek-ai/dsh-storage-domain' {
  export function domainTable<K extends string, V>(
    schema: { parse(data: unknown): V },
  ): DomainTableSpec<K, V>
}
