import type { JSX } from "react";
import { OpenUIAssistant } from "./openui-assistant";

export const metadata = {
  title: "Интерактивный помощник — Уездный кондитер",
  description: "Диалоговый интерфейс для подбора изделий и подготовки пожеланий к заказу.",
};

export default function AssistantStudioPage(): JSX.Element {
  return <OpenUIAssistant />;
}
