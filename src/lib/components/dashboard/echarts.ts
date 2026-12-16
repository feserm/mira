/** ECharts with only what the dashboard draws: a line on a cartesian grid, the axis tooltip and the aria
 *  description, rendered as SVG. Imported dynamically from the browser, so it is a chunk of its own that the
 *  server never runs and pages without a chart never load. */
import { use } from 'echarts/core';
import { LineChart } from 'echarts/charts';
import { AriaComponent, GridComponent, TooltipComponent } from 'echarts/components';
import { SVGRenderer } from 'echarts/renderers';

use([LineChart, GridComponent, TooltipComponent, AriaComponent, SVGRenderer]);

export { init } from 'echarts/core';
export type { EChartsType } from 'echarts/core';
