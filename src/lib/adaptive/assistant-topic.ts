const ADAPTIVE_TOPIC_RULES: Array<{ key: string; pattern: RegExp }> = [
  { key: "gift_ideas", pattern: /подар|сюрприз|удивить|порадовать/i },
  { key: "important_dates", pattern: /не забыть|важная дата|годовщин|дата рождения|памятн.*дат/i },
  { key: "family_event", pattern: /родител|мам[аеуы]|пап[аеуы]|семь[яеи]|семей/i },
  { key: "celebration", pattern: /праздник|день рождения|юбиле|корпоратив|вечерин|торжеств|свадьб|коллег/i },
  { key: "event_planning", pattern: /организова|спланирова|мероприят|гост[ейя]|приглаш|сладкий стол/i },
  { key: "cake_design", pattern: /торт|декор|украшени|фигурк|начинк|дизайн изделия/i },
  { key: "budget", pattern: /бюджет|сколько стоит|стоимость праздника|эконом|цена заказа/i },
  { key: "pricing", pattern: /себестоим|наценк|маржин|рассчитать цену|калькулятор цены/i },
  { key: "delivery", pattern: /доставк|самовывоз|курьер|привезти|адрес получения/i },
  { key: "ingredients", pattern: /ингредиент|сырь[её]|закупк|мук[аи]|шоколад|сливк/i },
  { key: "production", pattern: /производств|срок изготов|загрузка|заказов на дату|график работы/i },
];

/**
 * Возвращает только нормализованную тему. Исходный текст сообщения
 * никогда не записывается в журнал адаптивных событий.
 */
export function inferAdaptiveAssistantTopic(message: string): string | null {
  return ADAPTIVE_TOPIC_RULES.find(({ pattern }) => pattern.test(message))?.key ?? null;
}
