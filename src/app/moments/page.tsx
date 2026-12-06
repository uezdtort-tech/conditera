import type { JSX } from "react";
import { MomentsWorkspace } from "@/components/moments/moments-workspace";
import { Header } from "@/components/layout/header";
import { Footer } from "@/components/layout/footer";

export const metadata = {
  title: "Личные события — Conditera",
  description: "Приватный календарь важных дат, встреч и семейных событий.",
};

export default function MomentsPage(): JSX.Element {
  return (
    <>
      <Header />
      <MomentsWorkspace />
      <Footer />
    </>
  );
}
