import type { JSX } from "react";
import { MomentsWorkspace } from "@/components/moments/moments-workspace";

export const metadata = {
  title: "Личные события — Conditera",
  description: "Приватный календарь важных дат, встреч и семейных событий.",
};

export default function MomentsPage(): JSX.Element {
  return <MomentsWorkspace />;
}
