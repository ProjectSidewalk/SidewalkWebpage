package models.utils

import java.text.NumberFormat
import java.util.Locale

/**
 * Short counts for tight captions: "123K" for 123,421 (#6092). Written the way a browser's compact number format
 * writes them, since `statCaption.js` fills in the same captions on pages whose numbers arrive by JS. From about
 * ten million up the two can differ by a thousands separator ("1000萬" here, "1,000萬" there).
 */
object CompactCount {

  /**
   * @param locale Decides the units: German keeps thousands whole, Chinese counts in ten-thousands.
   * @return The count shortened, with one decimal only after a single leading digit: "9.4K", "13K", "123K".
   */
  def format(count: Int, locale: Locale): String = {
    val format = NumberFormat.getCompactNumberInstance(locale, NumberFormat.Style.SHORT)
    format.setMaximumFractionDigits(1)
    def powerOfTen(exponent: Int): Long = math.pow(10, exponent).toLong

    // Rounded here, in whole numbers. Java would round 1,150 as 1.15, which a computer stores as a hair less, and
    // write "1.1K" where a browser writes "1.2K".
    val digits = count.toString.length
    // How many digits this language puts before its unit for a number this long: 1 in "1K", 3 in "100K".
    val leadingDigits = format.format(powerOfTen(digits - 1)).count(_.isDigit)
    val unit          = powerOfTen(digits - leadingDigits)
    val step          = if (leadingDigits == 1 && unit >= 10) unit / 10 else unit
    format.format((count + step / 2) / step * step)
  }
}
