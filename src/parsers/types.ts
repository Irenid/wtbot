import type { ParsedItem } from '../db/index.js'

/** Результат одного запуска парсера */
export interface ParseOutput {
  /** Краткая сводка запуска — видна на дашборде и в /stats */
  summary: string
  /**
   * Собранные записи. Сохраняются в БД пачкой в одной транзакции,
   * с дедупликацией: неизменившиеся пропускаются, изменившиеся обновляются.
   */
  items?: ParsedItem[]
  replayRecovery?: {
    startedAt: number
    sinceTs: number
    nextPage: number
    lastFullAt: number
    rangeEndTs?: number
    rangeWidthSec?: number
    rangeVerificationPage?: number
    rangeVerificationRetryAt?: number
    retryIds: string[]
  }
}

export interface ParserSource {
  /** Уникальное имя источника — попадает в БД и статистику */
  name: string
  /** Интервал между запусками, мс */
  intervalMs: number
  /**
   * Один цикл парсинга. Верни сводку и (опционально) записи;
   * при ошибке — бросай исключение. signal отменяется при остановке
   * планировщика: длинный обход должен проверять его между запросами.
   */
  /** Publish a completed live batch before continuing with recovery. */
  run(signal: AbortSignal, publishItems?: (items: ParsedItem[]) => void): Promise<ParseOutput>
}
