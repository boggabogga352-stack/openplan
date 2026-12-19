import { redirect } from "@solidjs/router"

export async function GET() {
  return redirect("https://github.com/boggabogga352-stack/openplan/issues/new")
}
