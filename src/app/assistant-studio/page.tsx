import { OpenUIAssistant } from "./openui-assistant";

export const metadata = {
  title: "Интерактивный помощник — Уездный кондитер",
  description: "Диалоговый интерфейс для подбора изделий и подготовки пожеланий к заказу.",
};

export default function AssistantStudioPage(): React.JSX.Element {
  return <OpenUIAssistant />;
}
