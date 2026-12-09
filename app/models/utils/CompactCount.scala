package models.utils

import java.math.RoundingMode
import java.text.NumberFormat
import java.util.Locale

/**
 * Short counts for tight captions: "123K" for 123,421 (#6092). Written the way a browser's compact number format
 * writes them, since `statCaption.js` fills in the same captions on pages whose numbers arrive by JS.
 */
object CompactCount {

  /**
   * @param locale Decides the units: German keeps thousands whole, Chinese counts in ten-thousands.
   * @return The count shortened, with one decimal only after a single leading digit: "9.4K", "13K", "123K".
   */
  def format(count: Int, locale: Locale): String = {
    def write(value: Long, decimals: Int): String = {
      val format = NumberFormat.getCompactNumberInstance(locale, NumberFormat.Style.SHORT)
      format.setRoundingMode(RoundingMode.HALF_UP)
      format.setMaximumFractionDigits(decimals)
      format.format(value)
    }
    def digits(text: String): String = text.filter(_.isDigit)

    // Java picks the unit before it rounds, so 999,500 would read "1000K". Hand it the round number instead.
    val nextPowerOfTen = math.pow(10, count.toString.length).toLong
    val roundsUpToIt   = digits(write(count, decimals = 0)) == "1000" && count >= nextPowerOfTen * 0.9995
    val value          = if (roundsUpToIt) nextPowerOfTen else count.toLong

    val withDecimal = write(value, decimals = 1)
    if (digits(withDecimal).length <= 2) withDecimal else write(value, decimals = 0)
  }
}
