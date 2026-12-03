import type { Metadata } from "next";
import UiCheckSection from "@/components/sections/UiCheckSection";

export const metadata: Metadata = { title: "Проверка UI" };

export default function UiCheckPage() {
  return <UiCheckSection />;
}
