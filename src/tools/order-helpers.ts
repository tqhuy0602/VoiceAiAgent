import { z } from "zod";
import type { Database } from "./database.ts";
import { ToolRefusal } from "./tool.ts";

export const ALLERGENS = ["dairy", "eggs", "fish", "gluten", "peanuts", "sesame", "shellfish", "soy", "tree nuts"] as const;

export const orderItemSchema = z.object({
  menu_item_id: z.string().describe("An ID from get_menu"),
  quantity: z.number().int().min(1).max(20),
  note: z.string().optional().describe("Special request, such as no onions"),
});

export const allergiesSchema = z.array(z.enum(ALLERGENS));

export interface RequestedOrderItem {
  menu_item_id: string;
  quantity: number;
  note?: string | undefined;
}

export interface PricedOrderItem {
  menu_item_id: string;
  name: string;
  quantity: number;
  note?: string | undefined;
  unit_price_usd: number;
}

/** Checks every dish against the menu, computes prices from the database, and flags allergen conflicts. */
export async function validateAndPriceItems(
  db: Database,
  requestedItems: readonly RequestedOrderItem[],
  allergies: readonly string[],
): Promise<{ items: PricedOrderItem[]; total_usd: number; warnings: string[] }> {
  const { data: menu } = await db
    .from("menu_items")
    .select("id, name, price_usd, allergens, is_available")
    .throwOnError();

  const warnings: string[] = [];
  const items: PricedOrderItem[] = requestedItems.map(({ menu_item_id, quantity, note }) => {
    const dish = menu.find((d) => d.id === menu_item_id);
    if (!dish) throw new ToolRefusal(`${menu_item_id} is not on the menu.`);
    if (!dish.is_available) throw new ToolRefusal(`${dish.name} is sold out.`);
    const dishAllergens = (dish.allergens as string[] | null) ?? [];
    const conflicts = allergies.filter((allergy) => dishAllergens.includes(allergy));
    if (conflicts.length) warnings.push(`${dish.name} contains ${conflicts.join(" and ")}.`);
    return { menu_item_id, name: dish.name as string, quantity, note, unit_price_usd: Number(dish.price_usd) };
  });

  const total_usd = items.reduce((total, item) => total + item.unit_price_usd * item.quantity, 0);
  return { items, total_usd, warnings };
}
