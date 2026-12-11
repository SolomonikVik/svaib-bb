export function markedTasksInstruction({ receiptId, count }: { receiptId: string; count: number }) {
  return '[Выбор задач View · ' + count + ' · ' + receiptId + '] Вызови svaib_view_task_command с этим receiptId и используй только этот выбор. Если он недоступен, спроси меня. Не подставляй текущие отметки.';
}
