#!/usr/bin/env node
/**
 * Shopify MCP Server
 * 
 * Read-only MCP server for Shopify Admin API with multi-store support.
 * Uses HTTP transport for remote/multi-client capability.
 * 
 * Auth: Pass Shopify Admin API token and store domain via headers:
 *   - x-shopify-store: mystore.myshopify.com
 *   - x-shopify-token: shpat_xxxxx
 */

import { McpServer } from "@modelcontextprotocol/server";
import { StreamableHTTPTransport } from "@modelcontextprotocol/node";
import { z } from "zod";

// ============================================================================
// Types
// ============================================================================

interface ShopifyConfig {
  store: string;
  token: string;
  apiVersion: string;
}

interface GraphQLResponse<T = unknown> {
  data?: T;
  errors?: Array<{
    message: string;
    extensions?: Record<string, unknown>;
  }>;
}

// ============================================================================
// Shopify GraphQL Client
// ============================================================================

class ShopifyClient {
  private config: ShopifyConfig;

  constructor(config: ShopifyConfig) {
    this.config = config;
  }

  private get endpoint(): string {
    return `https://${this.config.store}/admin/api/${this.config.apiVersion}/graphql.json`;
  }

  async query<T = unknown>(
    query: string,
    variables?: Record<string, unknown>
  ): Promise<T> {
    const response = await fetch(this.endpoint, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Shopify-Access-Token": this.config.token,
      },
      body: JSON.stringify({ query, variables }),
    });

    if (!response.ok) {
      const text = await response.text();
      throw new Error(
        `Shopify API error: ${response.status} ${response.statusText}\n${text}`
      );
    }

    const result = (await response.json()) as GraphQLResponse<T>;

    if (result.errors && result.errors.length > 0) {
      const messages = result.errors.map((e) => e.message).join("; ");
      throw new Error(`GraphQL errors: ${messages}`);
    }

    if (!result.data) {
      throw new Error("No data returned from Shopify API");
    }

    return result.data;
  }
}

// ============================================================================
// MCP Server Setup
// ============================================================================

const server = new McpServer({
  name: "mcp-shopify",
  version: "0.1.0",
});

// Helper to create Shopify client from context
function getShopifyClient(context: {
  headers?: Record<string, string>;
}): ShopifyClient {
  const headers = context.headers || {};
  const store = headers["x-shopify-store"] || headers["X-Shopify-Store"];
  const token = headers["x-shopify-token"] || headers["X-Shopify-Token"];

  if (!store) {
    throw new Error("Missing required header: x-shopify-store");
  }
  if (!token) {
    throw new Error("Missing required header: x-shopify-token");
  }

  return new ShopifyClient({
    store,
    token,
    apiVersion: "2025-01",
  });
}

// ============================================================================
// Tools - Shop
// ============================================================================

server.tool(
  "get_shop_info",
  "Get basic information about the Shopify store",
  {},
  async (_args, context) => {
    const shopify = getShopifyClient(context);

    const query = `
      query {
        shop {
          id
          name
          email
          primaryDomain {
            url
            host
          }
          currencyCode
          timezone
          plan {
            displayName
          }
        }
      }
    `;

    const data = await shopify.query<{ shop: Record<string, unknown> }>(query);
    return {
      content: [
        {
          type: "text",
          text: JSON.stringify(data.shop, null, 2),
        },
      ],
    };
  }
);

// ============================================================================
// Tools - Products
// ============================================================================

server.tool(
  "get_products",
  "Fetch products from the store with optional filtering",
  {
    first: z
      .number()
      .optional()
      .describe("Number of products to fetch (default: 10, max: 250)"),
    query: z
      .string()
      .optional()
      .describe("Search query string (title, tags, etc.)"),
    after: z.string().optional().describe("Cursor for pagination"),
  },
  async (args, context) => {
    const shopify = getShopifyClient(context);
    const first = Math.min(args.first || 10, 250);

    const query = `
      query GetProducts($first: Int!, $query: String, $after: String) {
        products(first: $first, query: $query, after: $after) {
          edges {
            node {
              id
              title
              handle
              description
              status
              vendor
              productType
              tags
              createdAt
              updatedAt
              variants(first: 5) {
                edges {
                  node {
                    id
                    title
                    sku
                    price
                    inventoryQuantity
                    availableForSale
                  }
                }
              }
              images(first: 1) {
                edges {
                  node {
                    url
                    altText
                  }
                }
              }
            }
            cursor
          }
          pageInfo {
            hasNextPage
            endCursor
          }
        }
      }
    `;

    const data = await shopify.query<{
      products: {
        edges: Array<{
          node: Record<string, unknown>;
          cursor: string;
        }>;
        pageInfo: { hasNextPage: boolean; endCursor: string };
      };
    }>(query, { first, query: args.query, after: args.after });

    return {
      content: [
        {
          type: "text",
          text: JSON.stringify(
            {
              products: data.products.edges.map((e) => e.node),
              pagination: data.products.pageInfo,
            },
            null,
            2
          ),
        },
      ],
    };
  }
);

server.tool(
  "get_product",
  "Fetch a single product by ID or handle",
  {
    id: z.string().optional().describe("Shopify product ID (gid://shopify/Product/xxx)"),
    handle: z.string().optional().describe("Product handle (URL-friendly name)"),
  },
  async (args, context) => {
    const shopify = getShopifyClient(context);

    if (!args.id && !args.handle) {
      throw new Error("Either 'id' or 'handle' must be provided");
    }

    let query: string;
    let variables: Record<string, unknown>;

    if (args.id) {
      query = `
        query GetProductById($id: ID!) {
          product(id: $id) {
            id
            title
            handle
            description
            descriptionHtml
            status
            vendor
            productType
            tags
            createdAt
            updatedAt
            publishedAt
            options {
              name
              values
            }
            variants(first: 100) {
              edges {
                node {
                  id
                  title
                  sku
                  price
                  compareAtPrice
                  inventoryQuantity
                  availableForSale
                  selectedOptions {
                    name
                    value
                  }
                }
              }
            }
            images(first: 20) {
              edges {
                node {
                  id
                  url
                  altText
                  width
                  height
                }
              }
            }
            metafields(first: 20) {
              edges {
                node {
                  namespace
                  key
                  value
                  type
                }
              }
            }
          }
        }
      `;
      variables = { id: args.id };
    } else {
      query = `
        query GetProductByHandle($handle: String!) {
          productByHandle(handle: $handle) {
            id
            title
            handle
            description
            descriptionHtml
            status
            vendor
            productType
            tags
            createdAt
            updatedAt
            publishedAt
            options {
              name
              values
            }
            variants(first: 100) {
              edges {
                node {
                  id
                  title
                  sku
                  price
                  compareAtPrice
                  inventoryQuantity
                  availableForSale
                  selectedOptions {
                    name
                    value
                  }
                }
              }
            }
            images(first: 20) {
              edges {
                node {
                  id
                  url
                  altText
                  width
                  height
                }
              }
            }
            metafields(first: 20) {
              edges {
                node {
                  namespace
                  key
                  value
                  type
                }
              }
            }
          }
        }
      `;
      variables = { handle: args.handle };
    }

    const data = await shopify.query<{
      product?: Record<string, unknown>;
      productByHandle?: Record<string, unknown>;
    }>(query, variables);

    const product = data.product || data.productByHandle;

    if (!product) {
      return {
        content: [
          {
            type: "text",
            text: "Product not found",
          },
        ],
        isError: true,
      };
    }

    return {
      content: [
        {
          type: "text",
          text: JSON.stringify(product, null, 2),
        },
      ],
    };
  }
);

server.tool(
  "search_products",
  "Search products by title, SKU, or tags",
  {
    query: z.string().describe("Search query (title, SKU, tags, vendor)"),
    first: z.number().optional().describe("Number of results (default: 20)"),
  },
  async (args, context) => {
    const shopify = getShopifyClient(context);
    const first = Math.min(args.first || 20, 250);

    const query = `
      query SearchProducts($first: Int!, $query: String!) {
        products(first: $first, query: $query) {
          edges {
            node {
              id
              title
              handle
              status
              vendor
              productType
              tags
              variants(first: 5) {
                edges {
                  node {
                    id
                    title
                    sku
                    price
                    inventoryQuantity
                  }
                }
              }
            }
          }
        }
      }
    `;

    const data = await shopify.query<{
      products: {
        edges: Array<{ node: Record<string, unknown> }>;
      };
    }>(query, { first, query: args.query });

    return {
      content: [
        {
          type: "text",
          text: JSON.stringify(
            data.products.edges.map((e) => e.node),
            null,
            2
          ),
        },
      ],
    };
  }
);

// ============================================================================
// Tools - Orders
// ============================================================================

server.tool(
  "get_orders",
  "Fetch orders from the store",
  {
    first: z.number().optional().describe("Number of orders (default: 10, max: 250)"),
    query: z.string().optional().describe("Filter query (e.g., 'status:open', 'created_at:>2024-01-01')"),
    after: z.string().optional().describe("Cursor for pagination"),
  },
  async (args, context) => {
    const shopify = getShopifyClient(context);
    const first = Math.min(args.first || 10, 250);

    const query = `
      query GetOrders($first: Int!, $query: String, $after: String) {
        orders(first: $first, query: $query, after: $after, sortKey: CREATED_AT, reverse: true) {
          edges {
            node {
              id
              name
              orderNumber
              processedAt
              createdAt
              updatedAt
              cancelledAt
              closed
              closedAt
              displayFinancialStatus
              displayFulfillmentStatus
              totalPriceSet {
                shopMoney {
                  amount
                  currencyCode
                }
              }
              subtotalPriceSet {
                shopMoney {
                  amount
                  currencyCode
                }
              }
              totalShippingPriceSet {
                shopMoney {
                  amount
                  currencyCode
                }
              }
              totalTaxSet {
                shopMoney {
                  amount
                  currencyCode
                }
              }
              customer {
                id
                email
                firstName
                lastName
              }
              lineItems(first: 50) {
                edges {
                  node {
                    id
                    title
                    quantity
                    variant {
                      id
                      sku
                      price
                    }
                  }
                }
              }
            }
            cursor
          }
          pageInfo {
            hasNextPage
            endCursor
          }
        }
      }
    `;

    const data = await shopify.query<{
      orders: {
        edges: Array<{
          node: Record<string, unknown>;
          cursor: string;
        }>;
        pageInfo: { hasNextPage: boolean; endCursor: string };
      };
    }>(query, { first, query: args.query, after: args.after });

    return {
      content: [
        {
          type: "text",
          text: JSON.stringify(
            {
              orders: data.orders.edges.map((e) => e.node),
              pagination: data.orders.pageInfo,
            },
            null,
            2
          ),
        },
      ],
    };
  }
);

server.tool(
  "get_order",
  "Fetch a single order by ID",
  {
    id: z.string().describe("Shopify order ID (gid://shopify/Order/xxx)"),
  },
  async (args, context) => {
    const shopify = getShopifyClient(context);

    const query = `
      query GetOrder($id: ID!) {
        order(id: $id) {
          id
          name
          orderNumber
          processedAt
          createdAt
          updatedAt
          cancelledAt
          closed
          closedAt
          displayFinancialStatus
          displayFulfillmentStatus
          confirmed
          confirmationNumber
          customerLocale
          note
          email
          phone
          totalPriceSet {
            shopMoney {
              amount
              currencyCode
            }
          }
          subtotalPriceSet {
            shopMoney {
              amount
              currencyCode
            }
          }
          totalShippingPriceSet {
            shopMoney {
              amount
              currencyCode
            }
          }
          totalTaxSet {
            shopMoney {
              amount
              currencyCode
            }
          }
          totalDiscountsSet {
            shopMoney {
              amount
              currencyCode
            }
          }
          customer {
            id
            email
            firstName
            lastName
            phone
          }
          shippingAddress {
            address1
            address2
            city
            province
            country
            zip
            phone
          }
          billingAddress {
            address1
            address2
            city
            province
            country
            zip
            phone
          }
          lineItems(first: 100) {
            edges {
              node {
                id
                title
                quantity
                variant {
                  id
                  title
                  sku
                  price
                  product {
                    id
                    title
                    handle
                  }
                }
                originalUnitPriceSet {
                  shopMoney {
                    amount
                  }
                }
                discountedUnitPriceSet {
                  shopMoney {
                    amount
                  }
                }
              }
            }
          }
          fulfillments {
            id
            status
            createdAt
            updatedAt
            trackingInfo {
              number
              url
              company
            }
          }
        }
      }
    `;

    const data = await shopify.query<{ order?: Record<string, unknown> }>(
      query,
      { id: args.id }
    );

    if (!data.order) {
      return {
        content: [
          {
            type: "text",
            text: "Order not found",
          },
        ],
        isError: true,
      };
    }

    return {
      content: [
        {
          type: "text",
          text: JSON.stringify(data.order, null, 2),
        },
      ],
    };
  }
);

// ============================================================================
// Tools - Customers
// ============================================================================

server.tool(
  "get_customers",
  "Fetch customers from the store",
  {
    first: z.number().optional().describe("Number of customers (default: 10, max: 250)"),
    query: z.string().optional().describe("Search query (name, email, phone)"),
    after: z.string().optional().describe("Cursor for pagination"),
  },
  async (args, context) => {
    const shopify = getShopifyClient(context);
    const first = Math.min(args.first || 10, 250);

    const query = `
      query GetCustomers($first: Int!, $query: String, $after: String) {
        customers(first: $first, query: $query, after: $after, sortKey: CREATED_AT, reverse: true) {
          edges {
            node {
              id
              email
              firstName
              lastName
              phone
              createdAt
              updatedAt
              state
              verifiedEmail
              tags
              defaultAddress {
                address1
                city
                province
                country
                zip
              }
              ordersCount {
                count
              }
              amountSpent {
                amount
                currencyCode
              }
            }
            cursor
          }
          pageInfo {
            hasNextPage
            endCursor
          }
        }
      }
    `;

    const data = await shopify.query<{
      customers: {
        edges: Array<{
          node: Record<string, unknown>;
          cursor: string;
        }>;
        pageInfo: { hasNextPage: boolean; endCursor: string };
      };
    }>(query, { first, query: args.query, after: args.after });

    return {
      content: [
        {
          type: "text",
          text: JSON.stringify(
            {
              customers: data.customers.edges.map((e) => e.node),
              pagination: data.customers.pageInfo,
            },
            null,
            2
          ),
        },
      ],
    };
  }
);

server.tool(
  "get_customer",
  "Fetch a single customer by ID",
  {
    id: z.string().describe("Shopify customer ID (gid://shopify/Customer/xxx)"),
  },
  async (args, context) => {
    const shopify = getShopifyClient(context);

    const query = `
      query GetCustomer($id: ID!) {
        customer(id: $id) {
          id
          email
          firstName
          lastName
          phone
          createdAt
          updatedAt
          state
          verifiedEmail
          tags
          note
          defaultAddress {
            address1
            address2
            city
            province
            country
            zip
            phone
          }
          addresses(first: 10) {
            edges {
              node {
                address1
                address2
                city
                province
                country
                zip
                phone
              }
            }
          }
          orders(first: 20) {
            edges {
              node {
                id
                name
                processedAt
                displayFinancialStatus
                displayFulfillmentStatus
                totalPriceSet {
                  shopMoney {
                    amount
                    currencyCode
                  }
                }
              }
            }
          }
          ordersCount {
            count
          }
          amountSpent {
            amount
            currencyCode
          }
          averageOrderAmount {
            amount
            currencyCode
          }
        }
      }
    `;

    const data = await shopify.query<{ customer?: Record<string, unknown> }>(
      query,
      { id: args.id }
    );

    if (!data.customer) {
      return {
        content: [
          {
            type: "text",
            text: "Customer not found",
          },
        ],
        isError: true,
      };
    }

    return {
      content: [
        {
          type: "text",
          text: JSON.stringify(data.customer, null, 2),
        },
      ],
    };
  }
);

// ============================================================================
// Tools - Inventory
// ============================================================================

server.tool(
  "get_inventory_levels",
  "Fetch inventory levels for a product variant",
  {
    variantId: z.string().describe("Shopify variant ID (gid://shopify/ProductVariant/xxx)"),
  },
  async (args, context) => {
    const shopify = getShopifyClient(context);

    const query = `
      query GetInventoryLevels($id: ID!) {
        productVariant(id: $id) {
          id
          title
          sku
          inventoryQuantity
          inventoryItem {
            id
            sku
            tracked
            inventoryLevels(first: 10) {
              edges {
                node {
                  id
                  quantities(names: ["available", "incoming", "committed", "damaged", "on_hand", "quality_control", "reserved", "safety_stock"]) {
                    name
                    quantity
                  }
                  location {
                    id
                    name
                    isActive
                  }
                }
              }
            }
          }
        }
      }
    `;

    const data = await shopify.query<{
      productVariant?: Record<string, unknown>;
    }>(query, { id: args.variantId });

    if (!data.productVariant) {
      return {
        content: [
          {
            type: "text",
            text: "Variant not found",
          },
        ],
        isError: true,
      };
    }

    return {
      content: [
        {
          type: "text",
          text: JSON.stringify(data.productVariant, null, 2),
        },
      ],
    };
  }
);

// ============================================================================
// HTTP Server
// ============================================================================

const PORT = process.env.PORT ? parseInt(process.env.PORT, 10) : 3000;
const HOST = process.env.HOST || "0.0.0.0";

// Create HTTP server with MCP StreamableHTTP transport
const transport = new StreamableHTTPTransport({
  port: PORT,
  host: HOST,
});

// Connect server to transport
await server.connect(transport);

console.log(`🛍️  Shopify MCP Server running on http://${HOST}:${PORT}`);
console.log(`   Multi-store support enabled`);
console.log(`   Required headers: x-shopify-store, x-shopify-token`);

// Graceful shutdown
process.on("SIGINT", async () => {
  console.log("\nShutting down...");
  await transport.close();
  process.exit(0);
});

process.on("SIGTERM", async () => {
  await transport.close();
  process.exit(0);
});
