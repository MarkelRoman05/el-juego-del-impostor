import { Pipe, PipeTransform } from "@angular/core";

@Pipe({ name: "names", standalone: true })
export class NamesPipe implements PipeTransform {
  transform(items: ReadonlyArray<{ name: string } | string> | null | undefined): string {
    const names = (items ?? [])
      .map((item) => (typeof item === "string" ? item : item.name))
      .filter(Boolean);
    if (names.length <= 1) {
      return names[0] ?? "";
    }
    return `${names.slice(0, -1).join(", ")} y ${names[names.length - 1]}`;
  }
}
