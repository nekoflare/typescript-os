// Shows off clsx (https://github.com/lukeed/clsx), an unmodified npm package,
// running in the kernel: every line below is a real clsx call.
import { print } from "jsos:intrinsics";
import { clsx } from "clsx";

interface Button {
  label: string;
  variant: string;
  size: string;
  disabled: boolean;
  loading: boolean;
}

function button(b: Button): string {
  const cls = clsx(
    "btn",
    `btn-${b.variant}`,
    b.size !== "md" && `btn-${b.size}`,
    { "btn-disabled": b.disabled, "btn-loading": b.loading },
  );
  return `<button class="${cls}">${b.label}</button>`;
}

function subsystem(name: string, up: boolean, warnings: number): string {
  const cls = clsx("subsystem", up ? "up" : "down", {
    warn: warnings > 0,
    [`warn-${warnings}`]: warnings > 1,
  });
  return `  <li class="${cls}">${name}</li>`;
}

export function clsxDemo(): void {
  print("--- clsx, straight from npm ---");
  print(clsx("strings", "are", "joined"));
  print(clsx("falsy", false, null, undefined, 0, "", "values", "vanish"));
  print(clsx({ objects: true, keep: 1, truthy: "yes", keys: true, only: false }));
  print(clsx(["arrays", ["nest", ["as", ["deep"]]], "as", "you", "like"]));
  print(clsx("numbers", 1, 2, 3));
  print(`empty: "${clsx()}" "${clsx(false, [], {})}"`);

  print("--- a button component ---");
  print(button({ label: "Boot", variant: "primary", size: "md", disabled: false, loading: false }));
  print(button({ label: "Reboot", variant: "danger", size: "lg", disabled: false, loading: true }));
  print(button({ label: "Panic", variant: "ghost", size: "sm", disabled: true, loading: false }));

  print("--- a status board ---");
  print('<ul class="board">');
  print(subsystem("limine", true, 0));
  print(subsystem("serial", true, 0));
  print(subsystem("gc", true, 2));
  print(subsystem("network", false, 1));
  print("</ul>");
}
