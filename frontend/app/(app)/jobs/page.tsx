import { redirect } from "next/navigation";

// Плитка Jobs убрана из «Генераторов событий» (04.12.2026); SQL-джобы создаются в окне скрипта алерта.
// Старые ссылки ведут в хаб генераторов.
export default function Page() {
  redirect("/event-generators");
}
