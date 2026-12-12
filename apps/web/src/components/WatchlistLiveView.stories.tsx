import type { Meta, StoryObj } from "@storybook/react";
import { Theme } from "@astryxdesign/core/theme";
import { stoneTheme } from "@astryxdesign/theme-stone/built";
import WatchlistLiveView from "./WatchlistLiveView";

const meta = {
  title: "Design System/WatchlistLiveView",
  component: WatchlistLiveView,
  parameters: {
    docs: {
      description: {
        component: "Live alerts filtered on a watchlist's organisations, with CSV/JSON download.",
      },
    },
  },
  args: { limit: 50 },
  decorators: [
    (Story) => (
      <Theme theme={stoneTheme} mode="dark">
        <Story />
      </Theme>
    ),
  ],
} satisfies Meta<typeof WatchlistLiveView>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Default: Story = {};
export const ShortSession: Story = { args: { limit: 10 } };
